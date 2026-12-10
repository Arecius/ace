import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { copyScript, listingScript, reflinkScript } from '@/volumes/lib/scripts.ts';
import { Copy } from '@/volumes/operations/copy.ts';
import { runWithTrace } from '@/core/trace.ts';
import { fakeDocker, runs, verbs } from './fakeDocker.ts';

const input = {
  composeProject: 'ace-shop-feature',
  key: 'pgdata',
  source: 'shop_pgdata',
  target: 'ace-shop-feature_pgdata',
  image: 'postgres:16',
};

Deno.test('Volumes.Copy copies into a new labelled volume and checks both listings', async () => {
  const fake = fakeDocker({ volumes: ['shop_pgdata', 'ace-shop-feature_pgdata'] });

  assertEquals(await runWithTrace(fake.trace, () => Copy.execute({ ...fake.tools, ...input })), {
    target: 'ace-shop-feature_pgdata',
    listing: 'hash-1',
  });

  assertEquals(verbs(fake.calls), [
    'volume rm',
    'volume create',
    `run ${copyScript}`,
    `run ${listingScript}`,
    `run ${listingScript}`,
  ]);

  assertEquals(fake.calls[1], [
    'volume',
    'create',
    '--label',
    'com.docker.compose.project=ace-shop-feature',
    '--label',
    'com.docker.compose.volume=pgdata',
    'ace-shop-feature_pgdata',
  ]);

  assertEquals(fake.events, [
    'Volumes.Copy started',
    'Docker.InspectVolume started',
    'Docker.InspectVolume completed',
    'Docker.RemoveVolumes started',
    'Docker.RemoveVolumes completed',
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
  ]);

  const cloning = fakeDocker();

  await runWithTrace(cloning.trace, () =>
    Copy.execute({ ...cloning.tools, ...input, reflink: true, labels: { role: 'base' } }),
  );

  assertEquals(verbs(cloning.calls).slice(0, 2), ['volume create', `run ${reflinkScript}`]);
  assertEquals(cloning.calls[0], ['volume', 'create', '--label', 'role=base', input.target]);
});

Deno.test('Volumes.Copy rejects a copy onto its own source before Docker is asked', async () => {
  const fake = fakeDocker();

  for (const invalid of [{ target: input.source }, { image: '' }, { source: '' }]) {
    const rejection = await assertRejects(
      () => runWithTrace(fake.trace, () => Copy.execute({ ...fake.tools, ...input, ...invalid })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'volume_copy_invalid' }]);
  }

  assertEquals(fake.calls, []);
  assertEquals(fake.events.slice(0, 2), ['Volumes.Copy started', 'Volumes.Copy rejected']);
});

Deno.test('Volumes.Copy passes on what Docker said when it cannot create the volume', async () => {
  const fake = fakeDocker({
    answer: (argv) => (argv[1] === 'create' ? { exitCode: 1, stderr: 'no space' } : undefined),
  });

  const rejection = await assertRejects(
    () => runWithTrace(fake.trace, () => Copy.execute({ ...fake.tools, ...input })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'volume_copy_failed' }]);
  assertEquals(rejection.details, {
    stderr: 'no space',
    exitCode: 1,
    truncated: false,
    tool: 'docker',
  });

  assertEquals(verbs(fake.calls), ['volume create']);
});

Deno.test('Volumes.Copy deletes a copy that failed or lists something else', async () => {
  const differing = fakeDocker({
    answer: (argv) =>
      runs(argv, listingScript, input.target) ? { stdout: 'hash-2\n' } : undefined,
  });

  const mismatch = await assertRejects(
    () => runWithTrace(differing.trace, () => Copy.execute({ ...differing.tools, ...input })),
    Rejection,
  );

  assertEquals(mismatch.errors, [{ id: 'volume_copy_mismatch' }]);
  assertEquals(differing.calls.at(-1), ['volume', 'rm', input.target]);
  assertEquals(differing.existing.has(input.target), false);

  const empty = fakeDocker({
    answer: (argv) => (runs(argv, listingScript) ? { stdout: '\n' } : undefined),
  });

  const nothing = await assertRejects(
    () => runWithTrace(empty.trace, () => Copy.execute({ ...empty.tools, ...input })),
    Rejection,
  );

  assertEquals(nothing.errors, [{ id: 'volume_copy_mismatch' }]);

  const outcomes: [number, string][] = [
    [127, 'volume_copy_tool_missing'],
    [75, 'volume_reflink_unavailable'],
    [1, 'volume_copy_failed'],
  ];

  for (const [exitCode, error] of outcomes) {
    const failing = fakeDocker({
      answer: (argv) => (runs(argv, copyScript) ? { exitCode } : undefined),
    });

    const rejection = await assertRejects(
      () => runWithTrace(failing.trace, () => Copy.execute({ ...failing.tools, ...input })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: error }]);
    assertEquals(verbs(failing.calls), ['volume create', `run ${copyScript}`, 'volume rm']);
  }

  // The target's listing is still read when the source's is refused, and the source's refusal wins.
  const unlisted = fakeDocker({
    answer: (argv) => (runs(argv, listingScript, input.source) ? { exitCode: 127 } : undefined),
  });

  const refused = await assertRejects(
    () => runWithTrace(unlisted.trace, () => Copy.execute({ ...unlisted.tools, ...input })),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'volume_copy_tool_missing' }]);
  assertEquals(verbs(unlisted.calls), [
    'volume create',
    `run ${copyScript}`,
    `run ${listingScript}`,
    `run ${listingScript}`,
    'volume rm',
  ]);
});
