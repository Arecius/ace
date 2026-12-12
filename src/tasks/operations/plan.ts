import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation } from '@/core/operation.ts';
import type { Compose } from '@/docker/docker.ts';
import { hostPlace, planTask } from '@/tasks/lib/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type PlanInput = {
  compose: Compose;
  context: DerivedContext;
  task: string;
  forwarded: string[];
  // Where relative arguments start; the workspace folder when not given.
  directory?: string;
};

/**
 * Tasks.Plan: what running a task would do, without running it.
 *
 * @returns The tasks in order, the shard steps, the images to build and the services to start.
 * @error `task_unknown`: the task, or one it depends on, is not in ace.yaml.
 * @error `task_arguments_not_allowed`: arguments were given to a task that takes none.
 * @error `host_file_path_invalid`: an argument a `hostFiles` task would mount has a colon.
 * @error `dependency_cycle`, `reference_unknown`: the tasks' `dependsOn` do not form an order.
 * @error What the Compose model or the stack's plan refuses passes through.
 */
export const Plan = operation({
  name: 'Tasks.Plan',
  validate,
  process,
});

async function validate(input: PlanInput) {
  const { compose, context, task, forwarded } = input;

  const { model } = await Prepare.execute({ compose, context });

  return planTask(context.manifest, model, task, forwarded, hostPlace(context, input.directory));
}

function process(
  _input: PlanInput,
  planned: Awaited<ReturnType<typeof validate>>,
): Awaited<ReturnType<typeof validate>> {
  return planned;
}
