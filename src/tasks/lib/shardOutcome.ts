// What one shard's steps add up to: its result, and a step its deadline ended read as having run
// out of time.
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { exitOf, renamed } from '@/tasks/lib/runState.ts';
import type { StepEnd } from '@/tasks/runState.ts';
import type { ShardResult } from '@/tasks/shards.ts';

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

// A step its deadline ended reads as cancelled; it ran out of time.
export function ranOut(step: StepEnd, deadline: AbortSignal, cancelled: AbortSignal): StepEnd {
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

function endedBy(step: StepEnd | undefined, error: string): boolean {
  return step instanceof Rejection && step.errors.some(({ id }) => id === error);
}
