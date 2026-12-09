import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { firstEntryScript, listingScript, sizeScript } from '@/volumes/lib/scripts.ts';
import { Plan } from '@/volumes/operations/plan.ts';
import { runWithTrace } from '@/core/trace.ts';
import { fakeDocker, runs, verbs } from './fakeDocker.ts';

const model = ComposeSchema.parse({
  services: {
    db: {
      image: 'postgres:16',
      volumes: [{ type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' }],
    },
  },
  volumes: { pgdata: {}, uploads: {}, shared: { external: true } },
  networks: {},
});

const input = { composeProject: 'ace-shop-feature', from: 'shop', model, map: {}, move: false };

const oldStack = {
  volumes: ['shop_pgdata', 'shop_cache'],
  labelled: {
    shop_cache: { 'com.docker.compose.project': 'shop', 'com.docker.compose.volume': 'cache' },
  },
};

Deno.test('Volumes.Plan says what an import would copy and changes nothing', async () => {
  const fake = fakeDocker(oldStack);

  assertEquals(await runWithTrace(fake.trace, () => Plan.execute({ ...fake.tools, ...input })), {
    volumes: [
      {
        key: 'pgdata',
        target: 'ace-shop-feature_pgdata',
        source: 'shop_pgdata',
        image: 'postgres:16',
        usedKb: 100,
        imported: false,
        problem: null,
      },
      {
        key: 'uploads',
        target: 'ace-shop-feature_uploads',
        source: null,
        image: null,
        usedKb: null,
        imported: false,
        problem: { id: 'volume_source_missing' },
      },
    ],
    unmatched: ['shop_cache'],
    freeKb: 1000,
    neededKb: 111,
    problems: [],
  });

  assertEquals(verbs(fake.calls), ['image inspect', 'ps --all', 'ps --all', `run ${sizeScript}`]);
  assertEquals(fake.events, [
    'Volumes.Plan started',
    'Docker.ListVolumesByLabel started',
    'Docker.ListVolumesByLabel completed',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Docker.FetchImagePresence started',
    'Docker.FetchImagePresence completed',
    'Docker.ListVolumeContainerIds started',
    'Docker.ListVolumeContainerIds completed',
    'Docker.ListVolumeContainerIds started',
    'Docker.ListVolumeContainerIds completed',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Volumes.RunHelper started',
    'Docker.RunHelperContainer started',
    'Docker.RunHelperContainer completed',
    'Volumes.RunHelper completed',
    'Volumes.Plan completed',
  ]);
});

Deno.test('Volumes.Plan reports each volume that cannot be copied as a problem', async () => {
  const cases: [Parameters<typeof fakeDocker>[0], string[], boolean][] = [
    [
      { answer: (argv) => (argv[0] === 'image' ? { exitCode: 1 } : undefined) },
      ['volume_copy_image_missing'],
      false,
    ],
    [
      { answer: (argv) => (argv[0] === 'ps' ? { stdout: 'db-1\n' } : undefined) },
      ['volume_in_use'],
      false,
    ],
    [
      {
        volumes: ['shop_pgdata', 'ace-shop-feature_pgdata'],
        answer: (argv) =>
          runs(argv, firstEntryScript) || runs(argv, listingScript, 'ace-shop-feature_pgdata')
            ? { stdout: 'other\n' }
            : undefined,
      },
      ['volume_not_empty'],
      false,
    ],
    [
      {
        volumes: ['shop_pgdata', 'ace-shop-feature_pgdata'],
        answer: (argv) => (runs(argv, firstEntryScript) ? { stdout: './PG_VERSION\n' } : undefined),
      },
      [],
      true,
    ],
    [
      { answer: (argv) => (runs(argv, sizeScript) ? { stdout: '1000\n1000\n' } : undefined) },
      ['disk_space_insufficient'],
      false,
    ],
    [{ volumes: [] }, ['volume_source_missing'], false],
  ];

  for (const [options, problems, imported] of cases) {
    const fake = fakeDocker({ volumes: ['shop_pgdata'], ...options });
    const plan = await Plan.execute({ ...fake.tools, ...input });

    assertEquals(
      plan.problems,
      problems.map((id) => ({ id })),
    );

    assertEquals(plan.volumes[0].imported, imported);
  }
});

Deno.test('Volumes.Plan rejects a bad source or mapping before Docker is asked', async () => {
  const fake = fakeDocker(oldStack);

  const both = await assertRejects(
    () =>
      runWithTrace(fake.trace, () =>
        Plan.execute({ ...fake.tools, ...input, from: 'Shop!', map: { pgdata: 'ghost' } }),
      ),
    Rejection,
  );

  assertEquals(both.errors, [{ id: 'volume_source_invalid' }, { id: 'volume_key_unknown' }]);

  const own = await assertRejects(
    () =>
      runWithTrace(fake.trace, () =>
        Plan.execute({ ...fake.tools, ...input, from: 'ace-shop-feature' }),
      ),
    Rejection,
  );

  assertEquals(own.errors, [{ id: 'volume_source_invalid' }]);
  assertEquals(fake.calls, []);
  assertEquals(fake.events.slice(0, 2), ['Volumes.Plan started', 'Volumes.Plan rejected']);
});

Deno.test('Volumes.Plan passes on a refusal of Docker or of a helper container', async () => {
  const unlisted = fakeDocker({
    ...oldStack,
    answer: (argv) => (argv[0] === 'ps' ? { exitCode: 1, stderr: 'daemon gone' } : undefined),
  });

  const inspect = await assertRejects(
    () => runWithTrace(unlisted.trace, () => Plan.execute({ ...unlisted.tools, ...input })),
    Rejection,
  );

  assertEquals(inspect.errors, [{ id: 'docker_inspect_failed' }]);
  assertEquals(inspect.details, {
    stderr: 'daemon gone',
    exitCode: 1,
    truncated: false,
    tool: 'docker',
  });

  const outcomes: [{ stdout?: string; exitCode?: number }, string][] = [
    [{ stdout: 'du: not a number\n' }, 'volume_copy_failed'],
    [{ exitCode: 1 }, 'volume_copy_failed'],
    [{ exitCode: 127 }, 'volume_copy_tool_missing'],
  ];

  for (const [answer, error] of outcomes) {
    const failing = fakeDocker({
      ...oldStack,
      answer: (argv) => (runs(argv, sizeScript) ? answer : undefined),
    });

    const rejection = await assertRejects(
      () => runWithTrace(failing.trace, () => Plan.execute({ ...failing.tools, ...input })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: error }]);
  }
});
