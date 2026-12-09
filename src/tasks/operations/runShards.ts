import { operation, reject, Rejection } from '@/core/operation.ts';
import { FetchEngineCapacity } from '@/docker/operations/fetchEngineCapacity.ts';
import { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import type { SlotAmount } from '@/slots/pool.ts';
import { readHeld } from '@/slots/queries/held.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { chooseShards } from '@/tasks/lib/chooseShards.ts';
import type { Invocation, PlannedTask, ShardHost, Steps } from '@/tasks/runState.ts';
import { shardNotice } from '@/tasks/lib/slotNotices.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { RunShard, type ShardPlan } from '@/tasks/operations/runShard.ts';
import type { StepScope } from '@/tasks/operations/runStep.ts';
import { SweepContainers } from '@/tasks/operations/sweepContainers.ts';
import type { ShardResult, ShardRun } from '@/tasks/shards.ts';

type RunShardsInput = {
  // What every step of the run shares.
  scope: StepScope;
  // Where the steps run, and where a teardown runs: a Compose a cancel does not reach.
  live: Steps;
  lasting: Steps;
  // The label value of the run's containers, which each shard's steps extend.
  operationId: string;
  // Where the shards take their slots and write their limits, and where Ace says what it does.
  host: ShardHost;
  context: DerivedContext;
  invocation: Invocation;
  planned: TaskPlan;
  // The requested task, which has a parallel block.
  task: PlannedTask;
  // `--shards N`.
  flag: number | undefined;
  forwarded: string[];
  waits: boolean;
};

// What the engine has and what other runs hold at the start.
type Loaded = { capacity: ReturnType<typeof hostCapacity>; held: SlotAmount };

/**
 * Tasks.RunShards: runs a task with a parallel block as `count` shards at once, each in a one-off
 * container with its own limits, between its shard setup and teardown. Every shard runs to its
 * end whatever the others do; a cancel or the task's one deadline ends them all and the teardowns
 * still run, each under its own timeout. Once every teardown has run, the steps of each ended
 * shard are looked for once more.
 *
 * @returns How the shards went: their count and how it was chosen, the cpus and memory of each,
 *   the duration and each shard's result; the same object is in `shards` of the notes from the
 *   moment the count is known.
 * @error `slot_request_exceeds_capacity`: one shard asks more than the machine has, and the run
 *   waits for slots.
 * @error `slot_pool_unusable`: the slot pool could not be read.
 * @error `shard_limits_unwritable`: the folder for the shards' limits could not be made.
 * @error `task_shard_failed`: a shard did not end `ok`, with `operation_cancelled`,
 *   `operation_timeout` and `cleanup_incomplete` when they apply; the field `childExitCode` holds
 *   the exit code of the first failed shard that has one.
 */
export const RunShards = operation({
  name: 'Tasks.RunShards',
  context: ({ task }: RunShardsInput) => ({ task: task.id }),
  validate,
  process,
});

async function validate({ scope, host, task, waits }: RunShardsInput): Promise<Loaded> {
  const { cpus, memoryBytes } = task.parallel!;
  const capacity = hostCapacity(await FetchEngineCapacity.execute({ docker: scope.docker }));

  if (
    waits &&
    (cpus > capacity.cpus || (memoryBytes !== null && memoryBytes > capacity.memoryBytes))
  ) {
    return reject('slot_request_exceeds_capacity');
  }

  const held = await readHeld(host.slotsDir).catch(() => null);

  if (!held) {
    return reject('slot_pool_unusable');
  }

  return { capacity, held };
}

async function process(input: RunShardsInput, { capacity, held }: Loaded): Promise<ShardRun> {
  const { scope, live, lasting, operationId, host } = input;
  const { context, invocation, planned, task, flag, forwarded, waits } = input;
  const { notes } = scope;
  const parallel = task.parallel!;
  const timeoutMs = context.manifest.tasks[task.id].timeoutSeconds * 1000;
  const { slotsDir } = host;
  const { cpus, memoryBytes } = parallel;

  const { count, choice } = chooseShards({ parallel, flag, forwarded, capacity, held });
  const started = performance.now();
  const results: ShardResult[] = [];

  const run: ShardRun = {
    task: task.id,
    count,
    choice,
    cpus,
    memoryBytes,
    durationMs: 0,
    results,
  };

  notes.shards = run;
  host.notice(shardNotice(task.id, count, choice, memoryBytes));

  const folder = await Deno.makeTempDir({
    dir: host.temporaryFolder,
    prefix: 'ace-shards-',
  }).catch(() => null);

  if (!folder) {
    return reject('shard_limits_unwritable');
  }

  // Each shard's deadline starts once it holds its slots: a shard waiting for other runs, maybe
  // other projects', has not started its work. A cancel ends every shard, waiting or not.
  const cancelled = host.signal ?? new AbortController().signal;

  const slotCapacity = {
    cpus: capacity.cpus,
    ...(memoryBytes === null ? {} : { memoryBytes: capacity.memoryBytes }),
  };

  const plan: ShardPlan = {
    context,
    invocation,
    planned,
    task,
    count,
    cpus,
    memoryBytes,
    capacity,
    slotCapacity,
    slotsDir,
    cancelled,
    timeoutMs,
    folder,
    waits,
    host,
    scope,
    live,
    lasting,
    operationId,
  };

  try {
    const shards = Array.from({ length: count }, (_, index) => index + 1);

    results.push(...(await Promise.all(shards.map((shard) => RunShard.execute({ plan, shard })))));
  } finally {
    run.durationMs = Math.round(performance.now() - started);
    await Deno.remove(folder, { recursive: true }).catch(() => {});
  }

  // Once every teardown has run, the steps of each ended shard are looked for once more.
  const ended = results.filter(({ result }) => result === 'cancelled' || result === 'timed_out');

  const incomplete = ended.length
    ? await SweepContainers.execute({
        docker: scope.docker,
        composeProject: context.composeProject,
        labels: ended.flatMap(({ shard }) => labelsOf(operationId, shard)),
        cleanup: scope.cleanup,
        notes,
      })
    : new Set<string>();

  for (const { shard, errors } of ended) {
    if (
      labelsOf(operationId, shard).some((label) => incomplete.has(label)) &&
      !errors.some(({ id }) => id === 'cleanup_incomplete')
    ) {
      errors.push({ id: 'cleanup_incomplete' });
    }
  }

  const failed = results.filter(({ result }) => result !== 'ok');

  if (!failed.length) {
    return run;
  }

  const errors = results.flatMap((result) => result.errors.map(({ id }) => id));
  const childExitCode = failed.find(({ exitCode }) => exitCode !== null)?.exitCode ?? null;

  if (errors.includes('cleanup_incomplete')) {
    notes.cleanupComplete = false;
  }

  const said: Record<string, ShardResult['result']> = {
    operation_cancelled: 'cancelled',
    operation_timeout: 'timed_out',
  };

  throw new Rejection(
    [
      'task_shard_failed',
      ...['operation_cancelled', 'operation_timeout', 'cleanup_incomplete'].filter(
        (error) => errors.includes(error) || failed.some(({ result }) => result === said[error]),
      ),
    ],
    { fields: { childExitCode } },
  );
}

function labelsOf(operationId: string, shard: number): string[] {
  return ['-setup', '', '-teardown'].map((step) => `${operationId}-${shard}${step}`);
}
