// A task with a parallel block: how many shards, their slots and limits folder, the shards at
// once, the sweep for what ended shards left, and the run's result as a shard run.
import { reject, Rejection } from '@/core/operation.ts';
import { engineCapacity } from '@/infrastructure/docker.ts';
import { hostCapacity, readHeld } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { hostOf, type Invocation, type PlannedTask, type RunState } from '@/tasks/lib/runState.ts';
import { runShard, type ShardPlan } from '@/tasks/lib/shard.ts';
import { shardNotice } from '@/tasks/lib/slotNotices.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { chooseShards, type ShardResult, type ShardRun } from '@/tasks/shards.ts';
import { SweepContainers } from '@/tasks/operations/sweepContainers.ts';

// A task with a parallel block runs as `count` shards at once, each in a one-off
// container with its own limits, between its shard setup and teardown. Every shard runs to its
// end whatever the others do; a cancel or the task's one deadline ends them all and the
// teardowns still run, each under its own timeout.
export async function runShards(
  state: RunState,
  {
    context,
    invocation,
    planned,
    task,
    flag,
    forwarded,
    waits,
  }: {
    context: DerivedContext;
    invocation: Invocation;
    planned: TaskPlan;
    task: PlannedTask;
    flag: number | undefined;
    forwarded: string[];
    waits: boolean;
  },
): Promise<ShardRun> {
  const { notes } = state;
  const parallel = task.parallel!;
  const host = hostOf(state);
  const timeoutMs = context.manifest.tasks[task.id].timeoutSeconds * 1000;
  const { slotsDir } = host;
  const { cpus, memoryBytes } = parallel;
  const capacity = hostCapacity(await engineCapacity(state.cleanupDocker));

  if (
    waits &&
    (cpus > capacity.cpus || (memoryBytes !== null && memoryBytes > capacity.memoryBytes))
  ) {
    return reject('slot_request_exceeds_capacity');
  }

  const held = await readHeld(slotsDir).catch(() => null);

  if (!held) {
    return reject('slot_pool_unusable');
  }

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
  };

  try {
    const shards = Array.from({ length: count }, (_, index) => index + 1);

    results.push(...(await Promise.all(shards.map((shard) => runShard(state, plan, shard)))));
  } finally {
    run.durationMs = Math.round(performance.now() - started);
    await Deno.remove(folder, { recursive: true }).catch(() => {});
  }

  // Once every teardown has run, the steps of each ended shard are looked for once more.
  const ended = results.filter(({ result }) => result === 'cancelled' || result === 'timed_out');

  const incomplete = ended.length
    ? await SweepContainers.execute({
        docker: state.cleanupDocker,
        composeProject: context.composeProject,
        labels: ended.flatMap(({ shard }) => labelsOf(state.operationId, shard)),
        cleanup: state.cleanup,
        notes,
      })
    : new Set<string>();

  for (const { shard, errors } of ended) {
    if (
      labelsOf(state.operationId, shard).some((label) => incomplete.has(label)) &&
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

// A dependsOn task failed before any shard started: the run still fails as a shard run, and says
// how many shards it would have run when that was known without asking the engine.
export function notStarted(
  task: PlannedTask,
  dependency: string,
  flag: number | undefined,
  forwarded: string[],
  failure: Rejection,
): never {
  const parallel = task.parallel!;
  const none = { cpus: 0, memoryBytes: 0 };

  const known =
    flag !== undefined || forwarded.length || parallel.shards !== 'auto'
      ? chooseShards({ parallel, flag, forwarded, capacity: none, held: none })
      : null;

  const run: ShardRun = {
    task: task.id,
    count: known?.count ?? null,
    choice: known?.choice ?? null,
    cpus: parallel.cpus,
    memoryBytes: parallel.memoryBytes,
    durationMs: 0,
    results: [],
    notStarted: { reason: 'dependency_failed', task: dependency },
  };

  throw new Rejection(['task_shard_failed', ...failure.errors], {
    fields: { ...failure.fields, shards: run },
    details: failure.details,
  });
}

function labelsOf(operationId: string, shard: number): string[] {
  return ['-setup', '', '-teardown'].map((step) => `${operationId}-${shard}${step}`);
}
