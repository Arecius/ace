import { operation, Rejection } from '@/core/operation.ts';
import type { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import type { SlotLease, SlotRequest } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { chooseShards } from '@/tasks/lib/chooseShards.ts';
import { endOf } from '@/tasks/lib/runState.ts';
import type { Invocation, PlannedTask, ShardHost, StepEnd, Steps } from '@/tasks/runState.ts';
import { ranOut, shardOutcome } from '@/tasks/lib/shardOutcome.ts';
import { waitNotice } from '@/tasks/lib/slotNotices.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { RunStep, type RunStepInput, type StepScope } from '@/tasks/operations/runStep.ts';
import { writeTempFile } from '@/infrastructure/tempFiles.ts';
import { shardLimitArguments, shardLimitFile } from '@/tasks/lib/shardLimitOverride.ts';
import type { ShardResult } from '@/tasks/shards.ts';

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
  slotCapacity: SlotRequest['capacity'];
  slotsDir: string;
  // The run's cancel, read once per run.
  cancelled: AbortSignal;
  timeoutMs: number;
  // Where the shards write their limits.
  folder: string;
  waits: boolean;
  host: ShardHost;
  // What every step of the run shares.
  scope: StepScope;
  // Where the steps run, and where a teardown runs: a Compose a cancel does not reach.
  live: Steps;
  lasting: Steps;
  // The label value of the run's containers, which each shard's steps extend.
  operationId: string;
};

type RunShardInput = { plan: ShardPlan; shard: number };

/**
 * Tasks.RunShard: runs one shard of a sharded run: it takes its slots, then runs its setup, the
 * task under its limits and its teardown, which runs whatever came before it.
 *
 * @returns The shard's result: a cancel wins, then running out of time, then the first step that
 *   failed; with its exit code, its errors, how long it ran and how long it waited for its slots.
 *   A shard is never refused: what refused its steps or its slots is in its result.
 */
export const RunShard = operation({
  name: 'Tasks.RunShard',
  context: ({ plan, shard }: RunShardInput) => ({ task: plan.task.id, shard }),
  process,
});

async function process({ plan, shard }: RunShardInput): Promise<ShardResult> {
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
    scope,
    live,
    lasting,
    operationId,
  } = plan;

  const { notes } = scope;

  const tag = `${shard}/${count}`;
  const waitStarted = performance.now();

  let lease: SlotLease;

  try {
    lease = await Acquire.execute({
      dir: slotsDir,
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
          await endOf(notes, () =>
            RunStep.execute({
              ...scope,
              steps: live,
              context,
              invocation: shardInvocation,
              step: shardSetup,
              ...stepOptions('setup', environment, operationId, shard, tag, cancelled, deadline),
            }),
          ),
          deadline.signal,
          cancelled,
        )
      : null;

    let ran: StepEnd | undefined;

    if (!setup) {
      const limits = await writeTempFile({
        directory: folder!,
        ...shardLimitFile({ service: task.service, cpus, memoryBytes }),
      }).catch(() => null);

      if (!limits) {
        ran = new Rejection(['shard_limits_unwritable']);
      } else {
        try {
          const limited = {
            ...shardInvocation,
            prefix: [...invocation.prefix, ...shardLimitArguments(limits.path)],
          };

          ran = ranOut(
            await endOf(notes, () =>
              RunStep.execute({
                ...scope,
                steps: live,
                context,
                invocation: limited,
                step: task,
                ...stepOptions(null, environment, operationId, shard, tag, cancelled, deadline),
              }),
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
      ? await endOf(notes, () =>
          RunStep.execute({
            ...scope,
            context,
            invocation: shardInvocation,
            step: shardTeardown,
            ...stepOptions('teardown', environment, operationId, shard, tag, cancelled, deadline),
            steps: lasting,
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

function stepOptions(
  name: string | null,
  environment: Record<string, string>,
  operationId: string,
  shard: number,
  tag: string,
  cancelled: AbortSignal,
  deadline: AbortController,
): Pick<RunStepInput, 'environment' | 'operationLabel' | 'linePrefix' | 'until'> {
  return {
    environment,
    operationLabel: `${operationId}-${shard}${name ? `-${name}` : ''}`,
    linePrefix: `[${tag}${name ? ` ${name}` : ''}] `,
    until: AbortSignal.any([cancelled, deadline.signal]),
  };
}
