// One shard of a sharded run: its slots, its setup, the task under its limits and its teardown,
// and the result those steps add up to.
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { acquireSlots, type hostCapacity, type SlotLease } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import {
  endOf,
  exitOf,
  type Invocation,
  type PlannedTask,
  renamed,
  type RunState,
  type ShardHost,
  type StepEnd,
  type StepOptions,
} from '@/tasks/lib/runState.ts';
import { waitNotice } from '@/tasks/lib/slotNotices.ts';
import { runTask } from '@/tasks/lib/step.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { writeShardLimits } from '@/tasks/shardLimits.ts';
import type { chooseShards, ShardResult } from '@/tasks/shards.ts';

// What one shard takes from its run: the same for every shard of the run.
export type ShardPlan = {
  context: DerivedContext;
  invocation: Invocation;
  planned: TaskPlan;
  task: PlannedTask;
  count: ReturnType<typeof chooseShards>['count'];
  cpus: number;
  memoryBytes: number | null;
  capacity: ReturnType<typeof hostCapacity>;
  slotCapacity: Parameters<typeof acquireSlots>[1]['capacity'];
  slotsDir: string;
  // The run's cancel, read once per run.
  cancelled: AbortSignal;
  timeoutMs: number;
  // Where the shards write their limits.
  folder: string;
  waits: boolean;
  host: ShardHost;
};

// One shard's result from its steps: a cancel wins, then running out of time, then the first step
// that failed. `task` is undefined when the setup failed and the task never ran.
export function shardOutcome(
  setup: StepEnd,
  task: StepEnd | undefined,
  teardown: StepEnd,
): Pick<ShardResult, 'result' | 'exitCode' | 'errors'> {
  const steps = [setup, task, teardown].filter((step) => step instanceof Rejection);
  const errors = distinct(steps.flatMap((step) => step.errors));

  if (endedBy(setup, 'operation_cancelled') || endedBy(task, 'operation_cancelled')) {
    return { result: 'cancelled', exitCode: null, errors };
  }

  if (endedBy(setup, 'operation_timeout') || endedBy(task, 'operation_timeout')) {
    return { result: 'timed_out', exitCode: null, errors };
  }

  if (setup) {
    return { result: 'setup_failed', exitCode: exitOf(setup), errors };
  }

  if (task) {
    return { result: 'failed', exitCode: exitOf(task), errors };
  }

  if (teardown) {
    return { result: 'teardown_failed', exitCode: exitOf(teardown), errors };
  }

  return { result: 'ok', exitCode: 0, errors };
}

// Each error once, the first time it appears.
function distinct(errors: RejectionError[]): RejectionError[] {
  const seen = new Set<string>();

  return errors.filter((error) => {
    const key = JSON.stringify(error);

    return !seen.has(key) && Boolean(seen.add(key));
  });
}

export async function runShard(
  state: RunState,
  plan: ShardPlan,
  shard: number,
): Promise<ShardResult> {
  const {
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
  } = plan;

  const tag = `${shard}/${count}`;
  const waitStarted = performance.now();

  let lease: SlotLease;

  try {
    lease = await acquireSlots(slotsDir, {
      cpus,
      ...(memoryBytes === null ? {} : { memoryBytes }),
      capacity: slotCapacity,
      signal: cancelled,
      owner: { stack: context.composeProject, task: task.id, shard, shards: count },
      wait: waits,
      onWait: (others, holders) =>
        host.notice(waitNotice(tag, others, holders, capacity, memoryBytes !== null)),
    });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    // A shard that never got its slots never started, so it has nothing to tear down.
    const waitCancelled = error.errors.some(({ id }) => id === 'slot_wait_cancelled');
    const result = waitCancelled ? 'cancelled' : 'failed';
    const slotWaitMs = Math.round(performance.now() - waitStarted);

    return {
      shard,
      result,
      exitCode: null,
      durationMs: 0,
      slotWaitMs,
      errors: error.errors,
    };
  }

  const slotWaitMs = Math.round(performance.now() - waitStarted);

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const shardStarted = performance.now();
  const environment = { ACE_SHARD: String(shard), ACE_SHARDS: String(count) };

  // The shards' one-off containers run side by side in one Compose project, so Compose would
  // warn that each sees the others as orphans.
  const shardInvocation = {
    ...invocation,
    environment: { ...invocation.environment, COMPOSE_IGNORE_ORPHANS: 'true' },
  };

  try {
    const { shardSetup, shardTeardown } = planned;

    const setup = shardSetup
      ? ranOut(
          await endOf(state, () =>
            runTask(
              state,
              context,
              shardInvocation,
              shardSetup,
              stepOptions('setup', environment, state, shard, tag, cancelled, deadline),
            ),
          ),
          deadline.signal,
          cancelled,
        )
      : null;

    let ran: StepEnd | undefined;

    if (!setup) {
      const limits = await writeShardLimits({
        directory: folder!,
        service: task.service,
        cpus,
        memoryBytes,
      }).catch(() => null);

      if (!limits) {
        ran = new Rejection(['shard_limits_unwritable']);
      } else {
        try {
          const limited = {
            ...shardInvocation,
            prefix: [...invocation.prefix, ...limits.composeArguments],
          };

          ran = ranOut(
            await endOf(state, () =>
              runTask(
                state,
                context,
                limited,
                task,
                stepOptions(null, environment, state, shard, tag, cancelled, deadline),
              ),
            ),
            deadline.signal,
            cancelled,
          );
        } finally {
          await limits.remove().catch(() => {});
        }
      }
    }

    const teardown = shardTeardown
      ? await endOf(state, () =>
          runTask(state, context, shardInvocation, shardTeardown, {
            ...stepOptions('teardown', environment, state, shard, tag, cancelled, deadline),
            steps: state.lasting,
            until: undefined,
          }),
        )
      : null;

    return {
      shard,
      ...shardOutcome(setup, ran, teardown),
      durationMs: Math.round(performance.now() - shardStarted),
      slotWaitMs,
    };
  } finally {
    clearTimeout(timer);
    await lease.release();
  }
}

function endedBy(step: StepEnd | undefined, error: string): boolean {
  return step instanceof Rejection && step.errors.some(({ id }) => id === error);
}

// A step its deadline ended reads as cancelled; it ran out of time.
function ranOut(step: StepEnd, deadline: AbortSignal, cancelled: AbortSignal): StepEnd {
  return step &&
    deadline.aborted &&
    !cancelled.aborted &&
    step.errors.some(({ id }) => id === 'operation_cancelled')
    ? renamed(
        step,
        step.errors.map((error) =>
          error.id === 'operation_cancelled' ? 'operation_timeout' : error,
        ),
      )
    : step;
}

function stepOptions(
  name: string | null,
  environment: Record<string, string>,
  state: RunState,
  shard: number,
  tag: string,
  cancelled: AbortSignal,
  deadline: AbortController,
): StepOptions {
  return {
    environment,
    operation: `${state.operationId}-${shard}${name ? `-${name}` : ''}`,
    linePrefix: `[${tag}${name ? ` ${name}` : ''}] `,
    until: AbortSignal.any([cancelled, deadline.signal]),
  };
}
