import { assertEquals, assertRejects, assertStringIncludes } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { ComposeSchema } from '@/docker/lib/composeModel.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import {
  copyScript,
  listingScript,
  reflinkProbeScript,
  reflinkScript,
  sizeScript,
} from '@/volumes/lib/scripts.ts';
import { Seed } from '@/volumes/operations/seed.ts';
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

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['db'] },
  resources: { volumes: { pgdata: { seed: 'default' } } },
});

const input = {
  composeProject: 'ace-shop-feature',
  workspaceName: 'feature',
  manifest,
  model,
  sources: { default: 'ace-shop-default' },
  confirmCopy: false,
};

const source = 'ace-shop-default_pgdata';
const target = 'ace-shop-feature_pgdata';

type Answers = NonNullable<Parameters<typeof fakeDocker>[0]>['answer'];

// The source's service is running, and the filesystem has no reflinks.
const runningWithoutReflinks: Answers = (argv) => {
  if (argv[0] === 'ps') {
    return { stdout: 'db-1\trunning\t\n' };
  }

  return runs(argv, reflinkProbeScript) ? { exitCode: 75 } : undefined;
};

async function refusal(options: Parameters<typeof fakeDocker>[0], overrides = {}) {
  const fake = fakeDocker({ volumes: [source], ...options });

  const rejection = await assertRejects(
    () => runWithTrace(fake.trace, () => Seed.execute({ ...fake.tools, ...input, ...overrides })),
    Rejection,
  );

  return { rejection, fake };
}

Deno.test('Volumes.Seed clones the source volume the workspace does not have yet', async () => {
  const fake = fakeDocker({
    volumes: [source],
    answer: (argv) => (argv[0] === 'ps' ? { stdout: 'db-1\trunning\t\n' } : undefined),
  });

  assertEquals(await runWithTrace(fake.trace, () => Seed.execute({ ...fake.tools, ...input })), [
    {
      key: 'pgdata',
      target,
      from: 'default',
      source,
      strategy: 'reflink',
      paused: ['db-1'],
    },
  ]);

  assertEquals(verbs(fake.calls), [
    'image inspect',
    'ps --all',
    'volume create',
    `run ${reflinkProbeScript}`,
    'volume rm',
    'stop db-1',
    'volume create',
    `run ${reflinkScript}`,
    `run ${listingScript}`,
    `run ${listingScript}`,
    'start db-1',
  ]);

  assertEquals(fake.events, [
    'Volumes.Seed started',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Volumes.SeedVolume started',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Docker.FetchImagePresence started',
    'Docker.FetchImagePresence completed',
    'Docker.ListVolumeContainers started',
    'Docker.ListVolumeContainers completed',
    'Volumes.PickSeedStrategy started',
    'Volumes.CreateSeedVolume started',
    'Docker.CreateVolume started',
    'Docker.CreateVolume completed',
    'Volumes.CreateSeedVolume completed',
    'Volumes.RunHelper started',
    'Docker.RunHelperContainer started',
    'Docker.RunHelperContainer completed',
    'Volumes.RunHelper completed',
    'Docker.RemoveVolumes started',
    'Docker.RemoveVolumes completed',
    'Volumes.PickSeedStrategy completed',
    'Volumes.CopyPaused started',
    'Ace change',
    'Docker.StopContainers started',
    'Docker.StopContainers completed',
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
    'Docker.StartContainers started',
    'Docker.StartContainers completed',
    'Ace change',
    'Volumes.CopyPaused completed',
    'Volumes.SeedVolume completed',
    'Volumes.Seed completed',
  ]);

  const present = fakeDocker({ volumes: [source, target] });

  assertEquals(
    await runWithTrace(present.trace, () => Seed.execute({ ...present.tools, ...input })),
    [],
  );

  assertEquals(present.calls, []);
});

Deno.test(
  'Volumes.Seed rejects a request without its workspace before Docker is asked',
  async () => {
    const { rejection, fake } = await refusal({}, { workspaceName: '' });

    assertEquals(rejection.errors, [{ id: 'volume_seed_invalid' }]);
    assertEquals(rejection.fields, {});
    assertEquals(fake.calls, []);
    assertEquals(fake.events, ['Volumes.Seed started', 'Volumes.Seed rejected']);
  },
);

Deno.test(
  'Volumes.Seed refuses a source it cannot read safely, with what it had seeded',
  async () => {
    const noImage = await refusal({
      answer: (argv) => (argv[0] === 'image' ? { exitCode: 1 } : undefined),
    });

    assertEquals(noImage.rejection.errors, [{ id: 'volume_copy_image_missing' }]);
    assertEquals(noImage.rejection.fields, { seeded: [] });

    const task = await refusal({
      answer: (argv) => (argv[0] === 'ps' ? { stdout: 'task-1\trunning\tTrue\n' } : undefined),
    });

    assertEquals(task.rejection.errors, [{ id: 'volume_in_use' }]);
    assertEquals(verbs(task.fake.calls), ['image inspect', 'ps --all']);

    const unlisted = await refusal({
      answer: (argv) => (argv[0] === 'ps' ? { exitCode: 1, stderr: 'daemon gone' } : undefined),
    });

    assertEquals(unlisted.rejection.errors, [{ id: 'docker_inspect_failed' }]);
    assertEquals(unlisted.rejection.details, {
      stderr: 'daemon gone',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    });
  },
);

Deno.test('Volumes.Seed refuses a forced strategy that cannot work here', async () => {
  const reflink = await refusal({ answer: runningWithoutReflinks }, { strategy: 'reflink' });

  assertEquals(reflink.rejection.errors, [{ id: 'volume_reflink_unavailable' }]);
  assertEquals(verbs(reflink.fake.calls).slice(-2), [`run ${reflinkProbeScript}`, 'volume rm']);

  // Docker gives no mountpoint for the probe's volumes, so no overlay can be made.
  const overlay = await refusal({}, { strategy: 'overlay' });

  assertEquals(overlay.rejection.errors, [{ id: 'volume_overlay_unavailable' }]);
  assertEquals(verbs(overlay.fake.calls).slice(-3), ['volume rm', 'volume rm', 'volume rm']);
  assertEquals(overlay.fake.existing.size, 1);
});

Deno.test(
  'Volumes.Seed asks before a full copy stops a running service, and needs room',
  async () => {
    const unconfirmed = await refusal({ answer: runningWithoutReflinks }, { strategy: 'copy' });

    assertEquals(unconfirmed.rejection.errors, [{ id: 'volume_seed_confirmation_required' }]);
    assertEquals(unconfirmed.rejection.fields, { seeded: [] });
    assertEquals(verbs(unconfirmed.fake.calls), ['image inspect', 'ps --all']);

    const full = await refusal(
      { answer: (argv) => (runs(argv, sizeScript) ? { stdout: '1000\n1000\n' } : undefined) },
      { strategy: 'copy' },
    );

    assertEquals(full.rejection.errors, [{ id: 'disk_space_insufficient' }]);

    const unsized = await refusal(
      { answer: (argv) => (runs(argv, sizeScript) ? { stdout: 'du: failed\n' } : undefined) },
      { strategy: 'copy' },
    );

    assertEquals(unsized.rejection.errors, [{ id: 'volume_copy_failed' }]);
    assertEquals(verbs(unsized.fake.calls).at(-1), `run ${sizeScript}`);
  },
);

Deno.test('Volumes.Seed starts the source again when the stop or the copy is refused', async () => {
  const confirmed = { strategy: 'copy', confirmCopy: true };

  const unstopped = await refusal(
    {
      answer: (argv) =>
        argv[0] === 'stop' ? { exitCode: 1, stderr: 'cannot stop' } : runningWithoutReflinks(argv),
    },
    confirmed,
  );

  assertEquals(unstopped.rejection.errors, [{ id: 'volume_seed_source_stop_failed' }]);
  assertEquals(unstopped.rejection.details?.stderr, 'cannot stop');
  assertEquals(verbs(unstopped.fake.calls).slice(-2), ['stop db-1', 'start db-1']);

  const uncopied = await refusal(
    {
      answer: (argv) => (runs(argv, copyScript) ? { exitCode: 1 } : runningWithoutReflinks(argv)),
    },
    confirmed,
  );

  assertEquals(uncopied.rejection.errors, [{ id: 'volume_copy_failed' }]);
  assertEquals(verbs(uncopied.fake.calls).slice(-3), [
    `run ${copyScript}`,
    'volume rm',
    'start db-1',
  ]);

  const unstarted = await refusal(
    {
      answer: (argv) => (argv[0] === 'start' ? { exitCode: 1 } : runningWithoutReflinks(argv)),
    },
    confirmed,
  );

  assertEquals(unstarted.rejection.errors, [{ id: 'volume_seed_source_restart_failed' }]);
  assertEquals(unstarted.fake.existing.has(target), true);
});

Deno.test('Volumes.Seed deletes an overlay that does not list what its base lists', async () => {
  const { rejection, fake } = await refusal(
    {
      answer: (argv) => {
        if (argv[1] === 'inspect' && argv[0] === 'volume') {
          return { stdout: `/var/lib/docker/volumes/${argv.at(-1)}/_data\n` };
        }

        return runs(argv, listingScript, target) ? { stdout: 'hash-2\n' } : undefined;
      },
    },
    { strategy: 'overlay' },
  );

  assertEquals(rejection.errors, [{ id: 'volume_copy_mismatch' }]);
  assertEquals(fake.calls.slice(-2), [
    ['volume', 'rm', target],
    ['volume', 'rm', 'ace-shop-feature_pgdata_seedupper'],
  ]);

  // The snapshot of the source stays for the next workspace.
  assertEquals([...fake.existing].sort(), [source, `${source}_seedbase`]);
});

// What a seed said and what it asked Docker to stop and start, in the order they happened.
async function seededSaying(startExit: number) {
  const log: unknown[] = [];

  const fake = fakeDocker({
    volumes: [source],
    answer: (argv) => {
      if (argv[0] === 'ps') {
        return { stdout: 'db-1\trunning\t\tdb\ndb-2\trunning\t\tdb\n' };
      }

      if (argv[0] === 'stop' || argv[0] === 'start') {
        log.push(argv.join(' '));
      }

      return argv[0] === 'start' ? { exitCode: startExit } : undefined;
    },
  });

  const run = runWithTrace(fake.trace, () =>
    Seed.execute({ ...fake.tools, ...input, notice: (notice) => log.push(notice) }),
  );

  await run.catch((error) => {
    if (!(error instanceof Rejection)) {
      throw error;
    }
  });

  return { log, report: fake.trace.report };
}

const said = { key: 'pgdata', from: 'default', services: ['db'] };

Deno.test('Volumes.Seed says which services it stops before it stops them', async () => {
  const { log, report } = await seededSaying(0);

  assertEquals(log, [
    { id: 'volume_seeding', key: 'pgdata', from: 'default', strategy: 'reflink' },
    { id: 'volume_source_stopping', ...said },
    'stop db-1 db-2',
    'start db-1 db-2',
    { id: 'volume_source_started', ...said },
  ]);

  assertEquals(report.sourceStops, [
    { workspace: 'default', volume: 'pgdata', services: ['db'], startedAgain: true },
  ]);
});

Deno.test('Volumes.Seed does not say a source started again when it did not', async () => {
  const { log, report } = await seededSaying(1);

  assertEquals(log.at(-1), 'start db-1 db-2');
  assertEquals(report.sourceStops, [
    { workspace: 'default', volume: 'pgdata', services: ['db'], startedAgain: false },
  ]);
});

Deno.test('Volumes.Seed notes the snapshot it makes of the source for overlays', async () => {
  const asked: string[] = [];

  const fake = fakeDocker({
    volumes: [source],
    answer: (argv) => {
      asked.push(argv.join(' '));

      return argv[1] === 'inspect' && argv[0] === 'volume'
        ? { stdout: `/var/lib/docker/volumes/${argv.at(-1)}/_data\n` }
        : undefined;
    },
  });

  const trace = { ...fake.trace, report: {} as Record<string, unknown> };
  const overlay = { ...input, strategy: 'overlay' as const, checkout: '/projects/shop' };

  await runWithTrace(trace, () => Seed.execute({ ...fake.tools, ...overlay }));

  const created = asked.find((call) => call.includes('dev.ace.seed-role=base'));

  assertStringIncludes(String(created), 'dev.ace.seed-checkout=/projects/shop');

  assertEquals(trace.report.snapshotsCreated, [
    { workspace: 'default', volume: 'pgdata', snapshot: `${source}_seedbase` },
  ]);
});
