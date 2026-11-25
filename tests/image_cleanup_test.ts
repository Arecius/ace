import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { parseArguments } from '@/cli/arguments.ts';
import type { Notice } from '@/core/notice.ts';
import { Rejection } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Trace } from '@/core/trace.ts';
import { createDown } from '@/stacks/operations/down.ts';
import { createPruneImages } from '@/stacks/operations/prune-images.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
import { createSharedBuilds } from './helpers/shared-builds.ts';
import { outcome } from './helpers/fake-docker.ts';
import { testRoot } from './helpers/test-root.ts';
import { resultOf } from './helpers/result.ts';

const trace: Trace = {
  invocationId: 'cleanup',
  projectId: null,
  workspaceId: null,
  report: {},
  emit: () => {},
};

const own = 'ace-shop-default-11111111';
const other = 'ace-shop-default-22222222';
const cache = 'ace-build-shop:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1s';
type Image = { id: string; tags: string[]; stack?: string };

function inventory(images: Image[], used: string[] = []) {
  const removed: string[] = [];
  const calls: string[][] = [];

  const docker = {
    command: (argv: string[]) => {
      calls.push(argv);
      let stdout = '';

      if (argv[0] === 'ps') {
        stdout = used.map((_, i) => `container${i}`).join('\n');
      } else if (argv[0] === 'container') {
        stdout = used.join('\n');
      } else if (argv[1] === 'ls') {
        stdout = images.map(({ id }) => id).join('\n');
      } else if (argv[1] === 'inspect') {
        stdout = images
          .map(
            ({ id, tags, stack }) =>
              `${id}\t100\t${JSON.stringify(tags)}\t${JSON.stringify(stack ? { 'com.docker.compose.project': stack } : {})}`,
          )
          .join('\n');
      } else if (argv[1] === 'rm') {
        removed.push(argv[2]);
      }

      return Promise.resolve(outcome({ stdout }));
    },
  } as unknown as Docker;

  return { docker, calls, removed };
}

async function prune(images: Image[], options = {}, used: string[] = []) {
  const fake = inventory(images, used);
  const request = { projectId: 'shop', composeProject: own, ...options };

  const result = await resultOf(() =>
    createPruneImages({ docker: fake.docker, trace }).execute(request),
  );

  assert(result.success);

  return {
    ...fake,
    data: result.data as unknown as {
      decisions: { id: string; decision: string; reason: string; command?: string }[];
    },
  };
}

Deno.test('prune keeps only this checkout default and containers in every state', async () => {
  const { removed } = await prune(
    [
      { id: 'own', tags: [cache, `${own}-app:latest`], stack: own },
      { id: 'other', tags: [cache.replace('aaaa', 'bbbb'), `${other}-app:latest`], stack: other },
      { id: 'running', tags: [cache.replace('aaaa', 'cccc')], stack: other },
      { id: 'stopped', tags: [cache.replace('aaaa', 'dddd')], stack: other },
    ],
    {},
    ['running', 'stopped'],
  );

  assertEquals(removed, [cache.replace('aaaa', 'bbbb'), `${other}-app:latest`]);
});

Deno.test('legacy images require opt-in and unambiguous ownership', async () => {
  const images = [
    { id: 'legacy', tags: [`${other}-app:latest`], stack: other },
    {
      id: 'ambiguous',
      tags: ['ace-shop-foo-default-33333333-app:latest'],
      stack: 'ace-shop-foo-default-33333333',
    },
    {
      id: 'foreign',
      tags: ['ace-shopper-default-44444444-app:latest'],
      stack: 'ace-shopper-default-44444444',
    },
  ];

  assertEquals((await prune(images)).removed, []);
  const applied = await prune(images, { legacy: true });
  assertEquals(applied.removed, [`${other}-app:latest`]);
  const ambiguous = applied.data.decisions.find(({ id }) => id === 'ambiguous');
  assertEquals(ambiguous?.reason, 'ambiguous_owner');
  assertStringIncludes(ambiguous?.command ?? '', 'docker image rm');
  assertEquals(applied.data.decisions.find(({ id }) => id === 'foreign')?.decision, 'keep');
});

Deno.test('legacy prune keeps images used by stopped containers and own default', async () => {
  const result = await prune(
    [
      { id: 'own', tags: [`${own}-app:latest`], stack: own },
      { id: 'used', tags: [`${other}-app:latest`], stack: other },
    ],
    { legacy: true },
    ['used'],
  );

  assertEquals(result.removed, []);
});

Deno.test('dry run lists each image decision and never removes tags', async () => {
  const result = await prune(
    [
      { id: 'remove', tags: [cache, `${other}-app:latest`], stack: other },
      { id: 'keep', tags: [`${own}-app:latest`], stack: own },
    ],
    { dryRun: true, legacy: true },
  );

  assertEquals(result.removed, []);
  assertEquals(
    result.data.decisions.map(({ decision }) => decision),
    ['remove', 'keep'],
  );
});

Deno.test('build tag ownership never removes prefix-collision tags on a shared image', async () => {
  const foreign = 'ace-shop-foo-default-33333333-app:latest';

  const result = await prune([
    { id: 'shared', tags: [cache, `${other}-app:latest`, foreign], stack: other },
  ]);

  assertEquals(result.removed, [cache, `${other}-app:latest`]);
});

Deno.test('down --rmi local untags only this stack and leaves shared build tags', async () => {
  const fake = inventory([
    { id: 'shared', tags: [`${own}-app:latest`, `${other}-app:latest`, cache], stack: own },
  ]);

  const composeCalls: string[][] = [];

  const compose = {
    prepare: () =>
      Promise.resolve({ model: { services: { app: { build: '.' } }, volumes: {}, networks: {} } }),
    command: ({ argv }: { argv: string[] }) => {
      composeCalls.push(argv);

      return Promise.resolve(outcome());
    },
  } as unknown as Compose;

  // Admission/recovery queries are empty; only image inventory queries have results.
  const base = fake.docker.command;
  fake.docker.command = (argv: string[]) =>
    argv[0] === 'ps' ? Promise.resolve(outcome()) : base(argv);

  const context = {
    composeProject: own,
    manifest: { resources: { volumes: {} } },
  } as DerivedContext;

  const request = { context, rmi: 'local' as const };

  const result = await resultOf(() =>
    createDown({ docker: fake.docker, compose, trace }).execute(request),
  );

  assert(result.success);
  assertEquals(composeCalls, [['down', '--remove-orphans']]);
  assertEquals(fake.removed, [`${own}-app`]);
});

Deno.test('--rmi requires local; legacy and dry-run parse as flags', () => {
  assert(parseArguments(['down', '--rmi', 'local']).success);
  assertEquals(parseArguments(['down', '--rmi']).success, false);
  assertEquals(parseArguments(['down', '--rmi', 'all']).success, false);
  assert(parseArguments(['images', 'prune', '--legacy', '--dry-run']).success);
});

async function cacheBuild(name: string, value: string, reject = false) {
  const dir = join(testRoot, `cleanup-cache-${name}`);
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  const before = Deno.env.get('ACE_BUILD_CACHE_HOURS');
  Deno.env.set('ACE_BUILD_CACHE_HOURS', value);
  const calls: string[][] = [];
  const notices: Notice[] = [];
  let builds = 0;

  const docker = {
    command: (argv: string[]) => {
      calls.push(argv);

      return argv[0] === 'builder' && reject
        ? Promise.reject(new Rejection(['prune_failed']))
        : Promise.resolve(outcome({ exitCode: argv[0] === 'info' ? 1 : 0 }));
    },
  } as unknown as Docker;

  const shared = createSharedBuilds({
    docker,
    slotsDir: () => dir,
    notice: (notice) => notices.push(notice),
  });

  const request = {
    context: {
      composeProject: own,
      manifest: { project: { id: 'shop' }, services: { app: {} } },
      project: { root: dir },
    } as unknown as DerivedContext,
    model: {
      services: { app: { build: 'https://example.test/build.git' } },
      volumes: {},
      networks: {},
    } as ComposeModel,
    services: ['app'],
    force: true,
    build: () => {
      builds += 1;

      return Promise.resolve();
    },
  };

  try {
    assert((await resultOf(() => shared.prepare(request))).success);
    assert((await resultOf(() => shared.prepare(request))).success);

    return { calls, notices, builds, dir, shared, request };
  } finally {
    if (before === undefined) {
      Deno.env.delete('ACE_BUILD_CACHE_HOURS');
    } else {
      Deno.env.set('ACE_BUILD_CACHE_HOURS', before);
    }
  }
}

Deno.test('cache pruning uses a stamp and runs at most once per N/4 hours', async () => {
  const result = await cacheBuild('interval', '24');
  assertEquals(
    result.calls.filter(([verb]) => verb === 'builder'),
    [['builder', 'prune', '--filter', 'until=24h', '-f']],
  );

  const stamp = join(result.dir, 'build-cache.stamp');
  const modified = (await Deno.stat(stamp)).mtime;
  assert(modified);
  assert(Date.now() - modified.getTime() < 5000);
});

Deno.test('ACE_BUILD_CACHE_HOURS=0 disables pruning', async () => {
  const result = await cacheBuild('disabled', '0');
  assertEquals(
    result.calls.filter(([verb]) => verb === 'builder'),
    [],
  );
});

Deno.test('invalid cache hours are logged and never fail builds', async () => {
  for (const value of ['-1', 'NaN', 'Infinity', 'abc', '']) {
    const result = await cacheBuild(`invalid-${value}`, value);
    assertEquals(result.builds, 2);
    assertEquals(
      result.calls.filter(([verb]) => verb === 'builder'),
      [],
    );

    assertEquals(
      result.notices.filter(({ id }) => id === 'build_maintenance_setting_invalid'),
      // Said by each of the two builds.
      Array(2).fill({
        id: 'build_maintenance_setting_invalid',
        variable: 'ACE_BUILD_CACHE_HOURS',
        label: 'cache',
      }),
    );
  }
});

Deno.test('cache prune failure is logged without failing the build', async () => {
  const result = await cacheBuild('failure', '24', true);
  assertEquals(result.builds, 2);
  assertEquals(
    result.notices.filter(({ id }) => id.startsWith('build_cache_prune')),
    [{ id: 'build_cache_prune_unfinished' }],
  );
});

Deno.test('legacy ownership accounts for truncated project IDs and workspace hyphens', async () => {
  const stack = 'ace-abcdefghijklmnopqrst-default-33333333';
  const fake = inventory([{ id: 'truncated', tags: [`${stack}-app:latest`], stack }]);

  const result = await resultOf(() =>
    createPruneImages({ docker: fake.docker, trace }).execute({
      projectId: 'abcdefghijklmnopqrst',
      composeProject: 'own',
      legacy: true,
    }),
  );

  assert(result.success);
  assertEquals(result.data.decisions[0].reason, 'ambiguous_owner');
  assertEquals(fake.removed, []);
});

Deno.test('legacy images with a container in the compose project are kept', async () => {
  const fake = inventory([{ id: 'legacy', tags: [`${other}-app:latest`], stack: other }]);
  const { command } = fake.docker;
  fake.docker.command = (argv: string[]) =>
    argv.includes('--filter')
      ? Promise.resolve(outcome({ stdout: 'container-on-another-image' }))
      : command(argv);

  const result = await resultOf(() =>
    createPruneImages({ docker: fake.docker, trace }).execute({
      projectId: 'shop',
      composeProject: own,
      legacy: true,
    }),
  );

  assert(result.success);
  assertEquals(result.data.decisions[0].reason, 'compose_project_in_use');
  assertEquals(fake.removed, []);
});

Deno.test('an expired cache stamp allows maintenance again', async () => {
  const result = await cacheBuild('expired', '24');
  const date = new Date(Date.now() - 7 * 3600000);
  await Deno.utime(join(result.dir, 'build-cache.stamp'), date, date);
  const previous = Deno.env.get('ACE_BUILD_CACHE_HOURS');
  Deno.env.set('ACE_BUILD_CACHE_HOURS', '24');

  try {
    assert((await resultOf(() => result.shared.prepare(result.request))).success);
    assertEquals(result.calls.filter(([verb]) => verb === 'builder').length, 2);
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_BUILD_CACHE_HOURS');
    } else {
      Deno.env.set('ACE_BUILD_CACHE_HOURS', previous);
    }
  }
});

Deno.test(
  'slow cache maintenance does not delay build start and is joined before return',
  async () => {
    const dir = join(testRoot, 'cleanup-cache-slow');
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    const previous = Deno.env.get('ACE_BUILD_CACHE_HOURS');
    Deno.env.set('ACE_BUILD_CACHE_HOURS', '24');
    let building = false;
    let release!: () => void;
    let started!: () => void;

    const maintenanceStarted = new Promise<void>((resolve) => {
      started = resolve;
    });

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const docker = {
      command: async (argv: string[], deadline?: number) => {
        if (argv[0] === 'builder') {
          assert(building, 'maintenance blocked build start');
          // Long enough for a whole prune of a large cache, and still bounded.
          const budget = (deadline ?? 0) - Date.now();
          assert(budget > 20000 && budget <= 30000, `budget ${budget}`);
          started();
          await held;

          throw new Rejection(['operation_timeout']);
        }

        return outcome({ exitCode: argv[0] === 'info' ? 1 : 0 });
      },
    } as unknown as Docker;

    const shared = createSharedBuilds({
      docker,
      slotsDir: () => dir,
      notice: () => {},
    });

    try {
      const result = await resultOf(() =>
        shared.prepare({
          context: {
            composeProject: own,
            manifest: { project: { id: 'shop' }, services: { app: {} } },
            project: { root: dir },
          } as unknown as DerivedContext,
          model: {
            services: { app: { build: 'https://example.test/build.git' } },
            volumes: {},
            networks: {},
          } as ComposeModel,
          services: ['app'],
          force: true,
          build: async () => {
            building = true;
            await maintenanceStarted;
            release();
          },
        }),
      );

      assert(result.success);
    } finally {
      release();

      if (previous === undefined) {
        Deno.env.delete('ACE_BUILD_CACHE_HOURS');
      } else {
        Deno.env.set('ACE_BUILD_CACHE_HOURS', previous);
      }
    }
  },
);

Deno.test('image inventory tolerates Docker images whose Config has no Labels key', async () => {
  const fake = inventory([{ id: 'unlabelled', tags: [] }]);
  const { command } = fake.docker;
  fake.docker.command = (argv: string[]) =>
    argv[1] === 'inspect' && argv[3].includes('.Config.Labels')
      ? Promise.resolve(outcome({ exitCode: 1, stderr: 'map has no entry for key Labels' }))
      : command(argv);

  const result = await resultOf(() =>
    createPruneImages({ docker: fake.docker, trace }).execute({
      projectId: 'shop',
      composeProject: own,
      dryRun: true,
    }),
  );

  assert(result.success);
});

Deno.test(
  'build tag proves ownership of the labelled stack even when the project ID has hyphens',
  async () => {
    const stack = 'ace-shop-foo-default-22222222';
    const tags = ['ace-build-shop-foo:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1s', `${stack}-app:latest`];
    const fake = inventory([{ id: 'owned', tags, stack }]);

    const result = await resultOf(() =>
      createPruneImages({ docker: fake.docker, trace }).execute({
        projectId: 'shop-foo',
        composeProject: 'ace-shop-foo-default-11111111',
      }),
    );

    assert(result.success);
    assertEquals(fake.removed, tags);
  },
);

Deno.test('truncated Docker inventory is refused before any tags are removed', async () => {
  const fake = inventory([{ id: 'unused', tags: [cache, `${other}-app:latest`], stack: other }]);
  const { command } = fake.docker;
  fake.docker.command = async (argv: string[]) => {
    const result = await command(argv);

    return argv[1] === 'ls' ? { ...result, truncated: true } : result;
  };

  const result = await resultOf(() =>
    createPruneImages({ docker: fake.docker, trace }).execute({
      projectId: 'shop',
      composeProject: own,
    }),
  );

  assertEquals(result.success, false);
  assertEquals(fake.removed, []);
});
