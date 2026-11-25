import { operation } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import { planTask } from '@/tasks/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type PlanInput = {
  context: DerivedContext;
  task: string;
  forwarded: string[];
};

/**
 * Tasks.Plan: what running a task would do, without running it.
 *
 * @returns The tasks in order, the shard steps, the images to build and the services to start.
 * @error `task_unknown`: the task, or one it depends on, is not in ace.yaml.
 * @error `task_arguments_not_allowed`: arguments were given to a task that takes none.
 * @error `dependency_cycle`, `reference_unknown`: the tasks' `dependsOn` do not form an order.
 * @error What the Compose model or the stack's plan refuses passes through.
 */
export function createPlan({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation({
    name: 'Tasks.Plan',
    trace,
    validate,
    process: (_input: PlanInput, planned) => planned,
  });

  async function validate({ context, task, forwarded }: PlanInput) {
    const { model } = await compose.prepare({ context });

    return planTask(context.manifest, model, task, forwarded);
  }
}
