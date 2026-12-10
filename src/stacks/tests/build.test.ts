import type { Notice } from '@/core/notice.ts';
import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { Docker, ComposeModel } from '@/docker/docker.ts';
import { inputHash } from '@/stacks/queries/inputHash.ts';
import { Build } from '@/stacks/operations/build.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

const context = (root: string) =>
  ({
    composeProject: 'ace-shop-default-11111111',
    manifest: { project: { id: 'shop' }, services: { app: {} } },
    project: { root },
    repositoryRoots: [],
  }) as unknown as DerivedContext;

const model = (build: unknown) =>
  ({ services: { app: { build } }, volumes: {}, networks: {} }) as ComposeModel;

// The machine's maintenance runs beside the build, so the lines of its two operations interleave
// with each other in an order that varies between runs: each keeps its own order, and together
// they are all that is logged between holding the cpus and the end of the build.
const cachePrune = [
  'Stacks.PruneBuildCache started',
  'Ace change',
  'Docker.PruneBuildCache started',
  'Docker.PruneBuildCache completed',
  'Ace change',
  'Stacks.PruneBuildCache completed',
];

const buildReads = ['Docker.FetchImageContent started', 'Docker.FetchImageContent completed'];

const imagePrune = [
  'Stacks.PruneBuildImages started',
  'Docker.ListImageIds started',
  'Docker.ListImageIds completed',
  'Stacks.PruneBuildImages completed',
];

function assertBuildEvents(events: string[], before: string[], after: string[]): void {
  const maintenance = events.slice(before.length, events.length - after.length);

  assertEquals(events.slice(0, before.length), before);
  assertEquals(events.slice(events.length - after.length), after);
  assertEquals(maintenance.length, cachePrune.length + imagePrune.length + buildReads.length);
  assertEquals(
    maintenance.filter((event) => /^(Stacks|Docker)\.PruneBuildCache |^Ace change$/.test(event)),
    cachePrune,
  );

  assertEquals(
    maintenance.filter((event) => /^Stacks\.PruneBuildImages |^Docker\.ListImageIds /.test(event)),
    imagePrune,
  );

  assertEquals(
    maintenance.filter((event) => event.startsWith('Docker.FetchImageContent ')),
    buildReads,
  );
}

async function withFolder(run: (folder: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const folder = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot, prefix: 'build-' }));

  try {
    await Deno.writeTextFile(join(folder, 'Dockerfile'), 'FROM scratch\n');
    await run(folder);
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
}

// A Docker whose build listing is `listing` and whose commands exit with `exits`, by their first two
// words; `info` always fails, so no machine slot is held.
function building(folder: string, { listing = '', exits = {} as Record<string, number> } = {}) {
  const calls: string[] = [];
  const notices: Notice[] = [];
  const { trace, events } = tracing();

  const docker = {
    command: (argv: string[]) => {
      const line = argv.slice(0, 2).join(' ');

      calls.push(argv.join(' '));

      return Promise.resolve({
        exitCode: argv[0] === 'info' ? 1 : (exits[line] ?? 0),
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: line === 'image ls' ? listing : '',
        stderr: '',
        truncated: false,
      });
    },
  } as unknown as Docker;

  const deps = {
    docker,
    slotsDir: () => join(folder, 'slots'),
    notice: (notice: Notice) => {
      notices.push(notice);
    },
  };

  return { deps, trace, calls, notices, events };
}

Deno.test('Stacks.Build builds what no earlier build holds, and says so', () =>
  withFolder(async (folder) => {
    const { deps, trace, calls, notices, events } = building(folder);
    const built: string[][] = [];

    const results = await runWithTrace(trace, () =>
      Build.execute({
        ...deps,
        context: context(folder),
        model: model('https://example.test/build.git'),
        services: ['app'],
        build: (services) => {
          built.push(services);

          return Promise.resolve();
        },
      }),
    );

    assertEquals(
      results.map(({ service, outcome }) => [service, outcome]),
      [['app', 'unshared']],
    );

    assertEquals(built, [['app']]);
    assertEquals(calls.slice(0, 1), ['image ls --format {{.Tag}} ace-build-shop']);
    assertEquals(
      notices.filter(({ id }) => id === 'build_finished'),
      [{ id: 'build_finished', services: ['app'], seconds: 0 }],
    );

    assertBuildEvents(
      events,
      [
        'Stacks.Build started',
        'Stacks.ListBuilds started',
        'Docker.ListImageTags started',
        'Docker.ListImageTags completed',
        'Stacks.ListBuilds completed',
        'Stacks.HoldCpus started',
        'Slots.FetchCapacity started',
        'Docker.FetchEngineCapacity started',
        'Docker.FetchEngineCapacity rejected',
        'Slots.FetchCapacity rejected',
        'Stacks.HoldCpus completed',
      ],
      ['Stacks.Build completed'],
    );
  }),
);

Deno.test(
  'Stacks.Build tags an identical build instead of building, and gives the time it saved',
  () =>
    withFolder(async (folder) => {
      const hash = await inputHash(context(folder), model('.'), 'app');
      const { deps, calls, notices } = building(folder, { listing: `${hash}-7s\nother-3s\n` });
      let built = 0;

      const results = await Build.execute({
        ...deps,
        context: context(folder),
        model: model('.'),
        services: ['app'],
        build: () => {
          built += 1;

          return Promise.resolve();
        },
      });

      assertEquals(
        results.map(({ service, outcome, savedSeconds }) => [service, outcome, savedSeconds]),
        [['app', 'reused', 7]],
      );

      assertEquals(built, 0);

      assertEquals(
        calls.at(-1),
        `image tag ace-build-shop:${hash}-7s ace-shop-default-11111111-app`,
      );

      assertEquals(notices, [{ id: 'build_image_reused', service: 'app', saved: 7 }]);
    }),
);

Deno.test('Stacks.Build answers nothing for no services, before it asks Docker anything', () =>
  withFolder(async (folder) => {
    const { deps, calls } = building(folder);

    const results = await Build.execute({
      ...deps,
      context: context(folder),
      model: model('.'),
      services: [],
      build: () => Promise.reject(new Error('nothing to build')),
    });

    assertEquals(results, []);
    assertEquals(calls, []);
  }),
);

Deno.test(
  'Stacks.Build rejects with image_list_failed before it builds, and image_tag_failed on a reuse',
  () =>
    withFolder(async (folder) => {
      const refused = building(folder, { exits: { 'image ls': 1 } });

      const listing = await assertRejects(
        () =>
          runWithTrace(refused.trace, () =>
            Build.execute({
              ...refused.deps,
              context: context(folder),
              model: model('.'),
              services: ['app'],
              build: () => Promise.reject(new Error('must not build')),
            }),
          ),
        Rejection,
      );

      assertEquals(listing.errors, [{ id: 'image_list_failed' }]);
      assertEquals(refused.events, [
        'Stacks.Build started',
        'Stacks.ListBuilds started',
        'Docker.ListImageTags started',
        'Docker.ListImageTags completed',
        'Stacks.ListBuilds rejected',
        'Stacks.Build rejected',
      ]);

      const hash = await inputHash(context(folder), model('.'), 'app');
      const untaggable = building(folder, { listing: `${hash}-7s\n`, exits: { 'image tag': 1 } });

      const tagging = await assertRejects(
        () =>
          Build.execute({
            ...untaggable.deps,
            context: context(folder),
            model: model('.'),
            services: ['app'],
            build: () => Promise.reject(new Error('must not build')),
          }),
        Rejection,
      );

      assertEquals(tagging.errors, [{ id: 'image_tag_failed' }]);
    }),
);

Deno.test('Stacks.Build passes on what the build rejects with', () =>
  withFolder(async (folder) => {
    const { deps, trace, events } = building(folder);

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Build.execute({
            ...deps,
            context: context(folder),
            model: model('https://example.test/build.git'),
            services: ['app'],
            build: () => Promise.reject(new Rejection(['compose_failed'])),
          }),
        ),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
    assertBuildEvents(
      events,
      [
        'Stacks.Build started',
        'Stacks.ListBuilds started',
        'Docker.ListImageTags started',
        'Docker.ListImageTags completed',
        'Stacks.ListBuilds completed',
        'Stacks.HoldCpus started',
        'Slots.FetchCapacity started',
        'Docker.FetchEngineCapacity started',
        'Docker.FetchEngineCapacity rejected',
        'Slots.FetchCapacity rejected',
        'Stacks.HoldCpus completed',
      ],
      ['Stacks.Build rejected'],
    );
  }),
);
