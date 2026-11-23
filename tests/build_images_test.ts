import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { pruneBuildImages } from '@/stacks/build-images.ts';
import { outcome } from './helpers/fake-docker.ts';
import { testRoot } from './helpers/test-root.ts';

const repository = 'ace-build-shop';
const now = Date.parse('2026-03-10T18:00:00Z');
const hash = (letter: string) => letter.repeat(32);

type FakeImage = { id: string; tags: string[]; lastTagged: string };

// 2026-03-10T18:00Z is `now`: the first three were last tagged 7 hours, 7 days and 1 hour before.
const superseded: FakeImage = {
  id: 'sha256:superseded',
  tags: [`${repository}:${hash('a')}-12s`],
  lastTagged: '2026-03-10T11:00:00Z',
};

const current: FakeImage = {
  id: 'sha256:current',
  tags: [`${repository}:${hash('b')}-40s`, 'ace-shop-default-11111111-app:latest'],
  lastTagged: '2026-03-03T18:00:00Z',
};

const recent: FakeImage = {
  id: 'sha256:recent',
  tags: [`${repository}:${hash('c')}-3s`],
  lastTagged: '2026-03-10T17:00:00Z',
};

const twice: FakeImage = {
  id: 'sha256:twice',
  tags: [`${repository}:${hash('d')}-5s`, `${repository}:${hash('e')}-6s`],
  lastTagged: '2026-03-09T17:00:00Z',
};

const untimed: FakeImage = {
  id: 'sha256:untimed',
  tags: [`${repository}:${hash('f')}-9s`],
  lastTagged: '0001-01-01T00:00:00Z',
};

type FakeOptions = { refuse?: string[]; listFails?: boolean; removeFails?: string };

function fakeDocker(
  images: FakeImage[],
  { refuse = [], listFails = false, removeFails }: FakeOptions = {},
) {
  const calls: string[][] = [];
  const removed: string[][] = [];

  const docker = {
    command: (argv: string[]) => {
      calls.push(argv);

      if (argv[1] === 'ls') {
        const stdout = images
          .flatMap(({ id, tags }) =>
            tags
              .filter((tag) => tag.startsWith(`${repository}:`))
              .map((tag) => `${id}\t${tag.split(':')[1]}`),
          )
          .join('\n');

        return Promise.resolve(
          listFails ? fail('operation_timeout') : succeed(outcome({ stdout })),
        );
      }

      if (argv[1] === 'inspect') {
        const stdout = argv
          .slice(4)
          .map((id) => images.find((image) => image.id === id) as FakeImage)
          .map(
            ({ id, tags, lastTagged }) =>
              `${id}\t${JSON.stringify(tags)}\t${JSON.stringify(lastTagged)}`,
          )
          .join('\n');

        return Promise.resolve(succeed(outcome({ stdout })));
      }

      if (refuse.includes(argv[2])) {
        return Promise.resolve(succeed(outcome({ exitCode: 1, stderr: 'image is being used' })));
      }

      if (argv[2] === removeFails) {
        return Promise.resolve(fail('operation_timeout'));
      }

      removed.push(argv.slice(2));

      return Promise.resolve(succeed(outcome()));
    },
  } as unknown as Docker;

  return { docker, calls, removed };
}

async function prune(name: string, images: FakeImage[], options: FakeOptions & { hours?: string }) {
  const dir = join(testRoot, `build-images-${name}`);
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  const before = Deno.env.get('ACE_BUILD_IMAGE_HOURS');

  if (options.hours === undefined) {
    Deno.env.delete('ACE_BUILD_IMAGE_HOURS');
  } else {
    Deno.env.set('ACE_BUILD_IMAGE_HOURS', options.hours);
  }

  const fake = fakeDocker(images, options);
  const notices: string[] = [];

  const run = () =>
    pruneBuildImages(fake.docker, dir, repository, (line) => notices.push(line), now);

  try {
    await run();

    return { ...fake, notices, dir, run };
  } finally {
    if (before === undefined) {
      Deno.env.delete('ACE_BUILD_IMAGE_HOURS');
    } else {
      Deno.env.set('ACE_BUILD_IMAGE_HOURS', before);
    }
  }
}

Deno.test('builds no copy points at and unused for six hours lose their build tags', async () => {
  const result = await prune('unused', [superseded, current, recent, twice, untimed], {});

  assertEquals(result.removed, [superseded.tags, twice.tags]);
  assertEquals(result.notices, ['[build] removed 2 builds unused for 6h']);
  assertEquals(result.calls[0], [
    'image',
    'ls',
    '--no-trunc',
    '--format',
    '{{.ID}}\t{{.Tag}}',
    repository,
  ]);
});

Deno.test('ACE_BUILD_IMAGE_HOURS sets the age and 0 disables the removal', async () => {
  const day = await prune('day', [superseded, twice], { hours: '24' });
  assertEquals(day.removed, [twice.tags]);

  const disabled = await prune('disabled', [superseded, twice], { hours: '0' });
  assertEquals(disabled.calls, []);
});

Deno.test('invalid image hours are logged and remove nothing', async () => {
  for (const hours of ['-1', 'NaN', 'Infinity', 'abc', '']) {
    const result = await prune(`invalid-${hours}`, [superseded], { hours });

    assertEquals(result.calls, []);
    assertEquals(result.notices, [
      '[build] ACE_BUILD_IMAGE_HOURS must be a finite number of hours at least zero; image prune skipped',
    ]);
  }
});

Deno.test('a build Docker refuses to remove is left and not counted', async () => {
  const result = await prune('refused', [superseded, twice], { refuse: [superseded.tags[0]] });

  assertEquals(result.removed, [twice.tags]);
  assertEquals(result.notices, ['[build] removed 1 build unused for 6h']);
});

Deno.test('a second run inside a quarter of the age does nothing', async () => {
  const result = await prune('interval', [superseded], {});
  await result.run();

  assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 1);
});

Deno.test('a run that could not list the builds is tried again by the next one', async () => {
  const result = await prune('retry', [superseded], { listFails: true });
  assertEquals(result.removed, []);
  assertEquals(result.notices, ['[build] image prune did not finish; the next build goes on']);

  await result.run();
  assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 2);
});

Deno.test(
  'a run cut short says what it removed and leaves the rest to the next build',
  async () => {
    const result = await prune('cut', [superseded, twice], { removeFails: twice.tags[0] });

    assertEquals(result.removed, [superseded.tags]);
    assertEquals(result.notices, [
      '[build] removed 1 build unused for 6h',
      '[build] image prune did not finish; the next build goes on',
    ]);

    await result.run();
    assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 2);
  },
);
