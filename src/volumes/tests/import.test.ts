import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { copyScript } from '@/volumes/lib/scripts.ts';
import { Import } from '@/volumes/operations/import.ts';
import { runWithTrace } from '@/core/trace.ts';
import { fakeDocker, runs, verbs } from './fakeDocker.ts';

const model = ComposeSchema.parse({
  services: {
    db: {
      image: 'postgres:16',
      volumes: [{ type: 'volume', source: 'pgdata', target: '/var/lib/postgresql/data' }],
    },
  },
  volumes: { pgdata: {} },
  networks: {},
});

const input = { composeProject: 'ace-shop-feature', from: 'shop', model, map: {}, move: false };

const planned = {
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
  ],
  unmatched: [],
  freeKb: 1000,
  neededKb: 111,
  problems: [],
};

const untouched = {
  applied: false,
  copied: [],
  skipped: [],
  removed: [],
  notRemoved: [],
  keptSources: [],
};

Deno.test(
  'Volumes.Import plans only, or copies each volume and deletes a moved source',
  async () => {
    const planning = fakeDocker({ volumes: ['shop_pgdata'] });

    assertEquals(
      await runWithTrace(planning.trace, () =>
        Import.execute({ ...planning.tools, ...input, apply: false }),
      ),
      {
        ...planned,
        ...untouched,
      },
    );

    assertEquals(verbs(planning.calls).includes('volume create'), false);

    const fake = fakeDocker({ volumes: ['shop_pgdata'] });

    assertEquals(
      await runWithTrace(fake.trace, () =>
        Import.execute({ ...fake.tools, ...input, move: true, apply: true, confirmed: true }),
      ),
      {
        ...planned,
        ...untouched,
        applied: true,
        copied: ['ace-shop-feature_pgdata'],
        removed: ['shop_pgdata'],
      },
    );

    assertEquals(fake.calls.at(-1), ['volume', 'rm', 'shop_pgdata']);
    assertEquals(fake.events, [
      'Volumes.Import started',
      'Volumes.Plan started',
      'Docker.ListVolumesByLabel started',
      'Docker.ListVolumesByLabel completed',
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
      'Volumes.Copy started',
      'Docker.InspectVolume started',
      'Docker.InspectVolume completed',
      'Volumes.CreateSeedVolume started',
      'Docker.CreateVolume started',
      'Docker.CreateVolume completed',
      'Volumes.CreateSeedVolume completed',
      'Volumes.RunHelper started',
      'Docker.RunHelperContainer started',
      'Docker.RunHelperContainer completed',
      'Volumes.RunHelper completed',
      'Volumes.RunHelper started',
      'Docker.RunHelperContainer started',
      'Docker.RunHelperContainer completed',
      'Volumes.RunHelper completed',
      'Volumes.RunHelper started',
      'Docker.RunHelperContainer started',
      'Docker.RunHelperContainer completed',
      'Volumes.RunHelper completed',
      'Volumes.Copy completed',
      'Docker.RemoveVolumes started',
      'Docker.RemoveVolumes completed',
      'Volumes.Import completed',
    ]);
  },
);

Deno.test(
  'Volumes.Import refuses to apply a plan with problems, and hands the plan over',
  async () => {
    const fake = fakeDocker({
      volumes: ['shop_pgdata'],
      answer: (argv) => (argv[0] === 'ps' ? { stdout: 'db-1\n' } : undefined),
    });

    const rejection = await assertRejects(
      () =>
        runWithTrace(fake.trace, () => Import.execute({ ...fake.tools, ...input, apply: true })),
      Rejection,
    );

    const plan = {
      ...planned,
      volumes: [{ ...planned.volumes[0], usedKb: null, problem: { id: 'volume_in_use' } }],
      freeKb: null,
      neededKb: 0,
      problems: [{ id: 'volume_in_use' }],
    };

    assertEquals(rejection.errors, [{ id: 'volume_in_use' }]);
    assertEquals(rejection.fields, { volumes: plan });
    assertEquals(verbs(fake.calls), ['image inspect', 'ps --all']);
    assertEquals(fake.events.at(-1), 'Volumes.Import rejected');

    // The same plan is an answer, not a refusal, when nothing is applied.
    assertEquals(
      await runWithTrace(fake.trace, () =>
        Import.execute({ ...fake.tools, ...input, apply: false }),
      ),
      { ...plan, ...untouched },
    );

    const invalid = await assertRejects(
      () =>
        runWithTrace(fake.trace, () =>
          Import.execute({ ...fake.tools, ...input, from: 'ace-shop-feature', apply: true }),
        ),
      Rejection,
    );

    assertEquals(invalid.errors, [{ id: 'volume_source_invalid' }]);
    assertEquals(invalid.fields, {});
  },
);

Deno.test('Volumes.Import refuses to move volumes nobody said yes to, with the plan', async () => {
  const fake = fakeDocker({ volumes: ['shop_pgdata'] });

  const rejection = await assertRejects(
    () =>
      runWithTrace(fake.trace, () =>
        Import.execute({ ...fake.tools, ...input, move: true, apply: true }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'volume_move_confirmation_required' }]);
  assertEquals(rejection.fields, { volumes: planned });
  assertEquals(verbs(fake.calls).includes('volume create'), false);
  assertEquals(fake.existing.has('shop_pgdata'), true);
  assertEquals(fake.events.at(-1), 'Volumes.Import rejected');
});

Deno.test('Volumes.Import refuses the problems of a move before asking for its yes', async () => {
  const fake = fakeDocker({
    volumes: ['shop_pgdata'],
    answer: (argv) => (argv[0] === 'ps' ? { stdout: 'db-1\n' } : undefined),
  });

  const rejection = await assertRejects(
    () =>
      runWithTrace(fake.trace, () =>
        Import.execute({ ...fake.tools, ...input, move: true, apply: true }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'volume_in_use' }]);
});

Deno.test('Volumes.Import passes on a refused copy with what it had done', async () => {
  const fake = fakeDocker({
    volumes: ['shop_pgdata'],
    answer: (argv) =>
      runs(argv, copyScript) ? { exitCode: 1, stderr: 'cp: read error' } : undefined,
  });

  const rejection = await assertRejects(
    () =>
      runWithTrace(fake.trace, () =>
        Import.execute({ ...fake.tools, ...input, move: true, apply: true, confirmed: true }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'volume_copy_failed' }]);
  assertEquals(rejection.fields, { volumes: { ...planned, ...untouched, applied: true } });
  assertEquals(rejection.details, {
    stderr: 'cp: read error',
    exitCode: 1,
    truncated: false,
    tool: 'docker',
  });

  assertEquals(fake.existing.has('shop_pgdata'), true);
  assertEquals(fake.events.slice(-2), ['Volumes.Copy rejected', 'Volumes.Import rejected']);
});
