import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { ComposeInvocation } from '@/docker/docker.ts';
import {
  composeProject,
  contextOf,
  fakeCompose,
  fakeInspection,
  modelOf,
  tracing,
} from '@/stacks/tests/fakes.ts';
import type { PlannedTask, RunNotes } from '@/tasks/runState.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { RunShards } from '@/tasks/operations/runShards.ts';
import { stepDocker } from '@/tasks/tests/stepFakes.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const model = modelOf({ web: { image: 'web' } });

const invocation = {
  model,
  directory: '/work/shop',
  environment: {},
} as unknown as ComposeInvocation;

const parallel = { shards: 2, cpus: 1, memoryBytes: null, max: 8 };
const tasks = { suite: { service: 'web', argv: ['bin/suite'], parallel: { shards: 2, cpus: 1 } } };

const suite = {
  id: 'suite',
  service: 'web',
  mode: 'run',
  argv: ['bin/suite'],
  interactive: false,
  prerequisites: [],
  parallel,
} as unknown as PlannedTask;

const planned = {
  tasks: [suite],
  shardSetup: null,
  shardTeardown: null,
  builds: [],
  repositories: [],
  startupRoots: [],
} as unknown as TaskPlan;

async function sharding({ failing = '', cpus = 8, slotsAreAFile = false } = {}) {
  await Deno.mkdir(testRoot, { recursive: true });
  const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'sh-' });
  const slotsDir = join(folder, 's');

  if (slotsAreAFile) {
    await Deno.writeTextFile(slotsDir, '');
  }

  const { compose, commands } = fakeCompose({
    model,
    answer: (argv) => (failing && argv.includes(failing) ? { exitCode: 5 } : undefined),
  });

  const { docker, calls } = stepDocker({
    answer: (argv) =>
      argv[0] === 'info' ? { stdout: JSON.stringify({ cpus, memoryBytes: 8e9 }) } : undefined,
  });

  const notes: RunNotes = {};
  const notices: Notice[] = [];
  const steps = { compose, inspection: fakeInspection([]) };

  const input = {
    scope: {
      docker,
      cleanup: { deadlines: new Map<string, number>(), timeoutMs: 5000 },
      names: { next: 0 },
      notes,
      owner: '/owners/run-1',
      task: 'suite',
      temporaryFolder: folder,
    },
    live: steps,
    lasting: steps,
    operationId: 'run-1',
    host: { slotsDir, temporaryFolder: folder, notice: (notice: Notice) => notices.push(notice) },
    context: contextOf({ tasks }),
    invocation,
    planned,
    task: suite,
    flag: undefined,
    forwarded: [],
    waits: true,
  };

  return { input, commands, calls, notes, notices, folder };
}

Deno.test(
  'Tasks.RunShards runs every shard in a container of its own under its limits',
  async () => {
    const { input, commands, notes, folder } = await sharding();
    const { trace, events } = tracing();

    const run = await runWithTrace(trace, () => RunShards.execute(input));

    assertEquals(run.count, 2);
    assertEquals(run.choice, { by: 'fixed' });

    assertEquals(
      run.results.map(({ shard, result, exitCode, errors }) => ({
        shard,
        result,
        exitCode,
        errors,
      })),
      [
        { shard: 1, result: 'ok', exitCode: 0, errors: [] },
        { shard: 2, result: 'ok', exitCode: 0, errors: [] },
      ],
    );

    assertEquals(notes.shards, run);
    assertEquals(notes.removedContainers, []);

    // Each shard's step has its own name and the shard's environment. Which shard takes the
    // first name counter depends on which gets its slots first.
    const runs = commands.filter((argv) => argv[0] === 'run');
    assertEquals(runs.length, 2);

    const first = runs.find((argv) => argv.includes('ACE_SHARD=1')) ?? [];
    const second = runs.find((argv) => argv.includes('ACE_SHARD=2')) ?? [];
    const names = new RegExp(`^${composeProject}-web-run-1-([12])-([12])$`);

    const counterOf = (argv: string[], shard: string) =>
      argv.map((word) => names.exec(word)).find((match) => match?.[1] === shard)?.[2];

    assertEquals(first.includes('ACE_SHARDS=2'), true);
    assertEquals(second.includes('ACE_SHARDS=2'), true);
    assertEquals([counterOf(first, '1'), counterOf(second, '2')].sort(), ['1', '2']);

    // The limits folder is gone once the shards have ended.
    assertEquals(
      [...Deno.readDirSync(folder)].map(({ name }) => name),
      ['s'],
    );

    assertEquals(events.slice(0, 11), [
      'Tasks.RunShards started',
      'Slots.FetchCapacity started',
      'Docker.FetchEngineCapacity started',
      'Docker.FetchEngineCapacity completed',
      'Slots.FetchCapacity completed',
      'Slots.FetchHeld started',
      'Slots.FetchHeld completed',
      'Tasks.RunShard started',
      'Slots.Acquire started',
      'Tasks.RunShard started',
      'Slots.Acquire started',
    ]);

    assertEquals(events.filter((event) => event === 'Slots.Acquire completed').length, 2);

    assertEquals(events.filter((event) => event === 'Tasks.RunStep completed').length, 2);
    assertEquals(events.filter((event) => event === 'Tasks.RunShard completed').length, 2);
    assertEquals(events.at(-1), 'Tasks.RunShards completed');
  },
);

Deno.test('Tasks.RunShards rejects with task_shard_failed when a shard fails', async () => {
  const { input } = await sharding({ failing: 'ACE_SHARD=2' });
  const { trace, events } = tracing();

  const error = await assertRejects(
    () => runWithTrace(trace, () => RunShards.execute(input)),
    Rejection,
  );

  assertEquals(error.errors, [{ id: 'task_shard_failed' }]);
  assertEquals(error.fields, { childExitCode: 5 });
  assertEquals(events.at(-1), 'Tasks.RunShards rejected');
});

Deno.test(
  'Tasks.RunShards rejects a shard larger than the machine before any shard starts',
  async () => {
    const { input, commands, notes } = await sharding({ cpus: 1 });
    const big = { ...suite, parallel: { ...parallel, cpus: 64 } } as PlannedTask;

    const error = await assertRejects(
      () => runWithTrace(tracing().trace, () => RunShards.execute({ ...input, task: big })),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'slot_request_exceeds_capacity' }]);
    assertEquals(commands, []);
    assertEquals(notes, {});
  },
);

Deno.test(
  'Tasks.RunShards rejects with slot_pool_unusable when the slot pool cannot be read',
  async () => {
    const { input, commands } = await sharding({ slotsAreAFile: true });

    const error = await assertRejects(
      () => runWithTrace(tracing().trace, () => RunShards.execute(input)),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'slot_pool_unusable' }]);
    assertEquals(commands, []);
  },
);

Deno.test(
  'Tasks.RunShards rejects with shard_limits_unwritable when the limits folder cannot be made',
  async () => {
    const { input, commands, notes } = await sharding();
    const host = { ...input.host, temporaryFolder: '/nonexistent/ace-folder' };

    const error = await assertRejects(
      () => runWithTrace(tracing().trace, () => RunShards.execute({ ...input, host })),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'shard_limits_unwritable' }]);
    assertEquals(commands, []);
    assertEquals((notes.shards as { count: number }).count, 2);
  },
);
