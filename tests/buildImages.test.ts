import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { PruneBuildImages } from '@/stacks/operations/pruneBuildImages.ts';
import { runWithTrace, silentTrace } from '@/core/trace.ts';
import { Build } from '@/stacks/operations/build.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/composeModel.ts';
import { outcome } from './helpers/fakeDocker.ts';
import { testRoot } from './helpers/testRoot.ts';
import { resultOf } from './helpers/result.ts';

const repository = 'ace-build-shop';
const now = Date.parse('2026-03-10T18:00:00Z');
const hash = (letter: string) => letter.repeat(32);

type FakeImage = {
  id: string;
  tags: string[];
  lastTagged: string;
  created?: string;
  service?: string;
};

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

        return listFails
          ? Promise.reject(new Rejection(['operation_timeout']))
          : Promise.resolve(outcome({ stdout }));
      }

      if (argv[1] === 'inspect') {
        const stdout = argv
          .slice(4)
          .map((id) => images.find((image) => image.id === id) as FakeImage)
          .map(({ id, tags, lastTagged, created = '2026-01-01T00:00:00Z', service }) =>
            [
              id,
              JSON.stringify(tags),
              JSON.stringify(lastTagged),
              created,
              JSON.stringify(service ? { 'com.docker.compose.service': service } : null),
            ].join('\t'),
          )
          .join('\n');

        return Promise.resolve(outcome({ stdout }));
      }

      if (refuse.includes(argv[2])) {
        return Promise.resolve(outcome({ exitCode: 1, stderr: 'image is being used' }));
      }

      if (argv[2] === removeFails) {
        return Promise.reject(new Rejection(['operation_timeout']));
      }

      removed.push(argv.slice(2));

      return Promise.resolve(outcome());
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
  const notices: Notice[] = [];

  const run = () =>
    PruneBuildImages.execute({
      docker: fake.docker,
      dir,
      repository,
      notice: (notice) => notices.push(notice),
      now,
    });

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
  assertEquals(result.notices, [{ id: 'build_images_removed', count: 2, hours: 6 }]);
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
      {
        id: 'build_maintenance_setting_invalid',
        variable: 'ACE_BUILD_IMAGE_HOURS',
        label: 'image',
      },
    ]);
  }
});

Deno.test('a build Docker refuses to remove is left and not counted', async () => {
  const result = await prune('refused', [superseded, twice], { refuse: [superseded.tags[0]] });

  assertEquals(result.removed, [twice.tags]);
  assertEquals(result.notices, [{ id: 'build_images_removed', count: 1, hours: 6 }]);
});

Deno.test('a second run inside a quarter of the age does nothing', async () => {
  const result = await prune('interval', [superseded], {});
  await result.run();

  assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 1);
});

Deno.test('a run that could not list the builds is tried again by the next one', async () => {
  const result = await prune('retry', [superseded], { listFails: true });
  assertEquals(result.removed, []);
  assertEquals(result.notices, [{ id: 'build_image_prune_unfinished' }]);

  await result.run();
  assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 2);
});

Deno.test(
  'a run cut short says what it removed and leaves the rest to the next build',
  async () => {
    const result = await prune('cut', [superseded, twice], { removeFails: twice.tags[0] });

    assertEquals(result.removed, [superseded.tags]);
    assertEquals(result.notices, [
      { id: 'build_images_removed', count: 1, hours: 6 },
      { id: 'build_image_prune_unfinished' },
    ]);

    await result.run();
    assertEquals(result.calls.filter(([, verb]) => verb === 'ls').length, 2);
  },
);

Deno.test('ten new images of one service inside the hours are said, fewer are not', async () => {
  // Made 1 to 10 hours before `now`: six hours hold six of them, twenty-four hold all ten.
  const edits = Array.from(
    { length: 10 },
    (_, index): FakeImage => ({
      id: `sha256:edit${index}`,
      tags: [
        `${repository}:${index.toString(16).repeat(32)}-4s`,
        `ace-shop-w${index}-11111111-app`,
      ],
      lastTagged: '2026-03-10T17:30:00Z',
      created: `2026-03-10T${String(17 - index).padStart(2, '0')}:00:00Z`,
      service: 'app',
    }),
  );

  const quiet = await prune('churn-quiet', edits, {});
  assertEquals(quiet.notices, []);

  const said = await prune('churn-said', edits, { hours: '24' });
  assertEquals(said.notices, [{ id: 'build_image_churn', count: 10, service: 'app', hours: 24 }]);
});

// One build of `app` whose image holds `contents[0]` before the build and `contents[1]` after it.
async function rebuild(name: string, contents: [string, string], force = false) {
  const dir = join(testRoot, `build-images-${name}`);
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  const notices: Notice[] = [];
  let built = false;

  const docker = {
    command: (argv: string[]) => {
      const content = argv[1] === 'inspect' ? contents[built ? 1 : 0] : '';

      return Promise.resolve(outcome({ stdout: content, exitCode: argv[0] === 'info' ? 1 : 0 }));
    },
  } as unknown as Docker;

  const shared = {
    docker,
    slotsDir: () => dir,
    notice: (notice: Notice) => {
      notices.push(notice);
    },
  };

  const result = await resultOf(() =>
    Build.execute({
      ...shared,
      context: {
        composeProject: 'ace-shop-default-11111111',
        manifest: { project: { id: 'shop' }, services: { app: {} } },
        project: { root: dir },
      } as unknown as DerivedContext,
      model: {
        services: { app: { build: 'https://example.test/build.git' } },
        volumes: {},
        networks: {},
      } as ComposeModel,
      services: ['app'],
      force,
      build: () => {
        built = true;

        return Promise.resolve();
      },
    }),
  );

  assertEquals(result.success, true);

  return notices.filter(({ id }) => !id.includes('prun'));
}

const sameNotice = { id: 'build_image_rebuilt_same', service: 'app' };
const builtNotice = { id: 'build_finished', services: ['app'], seconds: 0 };

Deno.test(
  'a build that leaves the image as it was is said, one that changes it is not',
  async () => {
    assertEquals(await rebuild('same', ['["layer-1"]\t{}', '["layer-1"]\t{}']), [
      sameNotice,
      builtNotice,
    ]);

    assertEquals(await rebuild('changed', ['["layer-1"]\t{}', '["layer-2"]\t{}']), [builtNotice]);
  },
);

Deno.test('a first build and a forced build are not said to change nothing', async () => {
  assertEquals(await rebuild('first', ['', '["layer-1"]\t{}']), [builtNotice]);
  assertEquals(await rebuild('forced', ['["layer-1"]\t{}', '["layer-1"]\t{}'], true), [
    builtNotice,
  ]);
});

Deno.test('the report notes the builds that were removed', async () => {
  const trace = { ...silentTrace(), report: {} as Record<string, unknown> };

  await runWithTrace(trace, () => prune('noted', [superseded, current, twice], {}));

  assertEquals(trace.report, { buildImagesRemoved: [{ count: 2, unusedForHours: 6 }] });
});
