import { fail, failureOf, type OperationResult, Rejection, succeed } from '@/core/operation.ts';
import type { Manifest, Parallel } from '@/projects/schemas.ts';
import { plan as stackPlan, type Plan } from '@/stacks/plan.ts';
import { closure } from '@/core/graph.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

export type PlannedTask = {
  id: string;
  service: string;
  mode: 'run' | 'exec';
  interactive: boolean;
  argv: string[];
  prerequisites: string[];
  // How the task runs as shards, or null when it runs once.
  parallel: Parallel | null;
};

type TaskPlan = {
  // Run in this order, once; the requested task is last.
  tasks: PlannedTask[];
  // For a requested task that runs in shards: what runs before and after each shard.
  shardSetup: PlannedTask | null;
  shardTeardown: PlannedTask | null;
  builds: string[];
  repositories: string[];
  startupRoots: string[];
};

// Bridge: the stack's plan as the result this file still reads. `attempt` cannot stand here, as
// the callers below are not async. Removed when this domain moves to the operation base.
function plan(...input: Parameters<typeof stackPlan>): OperationResult<Plan> {
  try {
    return succeed(stackPlan(...input));
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return failureOf(error);
  }
}

// A script path as written, made explicitly relative when it has no directory part so the file
// runs instead of a program of that name on PATH.
export function scriptCommand(script: string): string {
  return script.includes('/') ? script : `./${script}`;
}

// The command a task runs: its argv, or its script.
function commandOf(task: Manifest['tasks'][string], forwarding: boolean): string[] {
  if (task.script !== undefined) {
    return [scriptCommand(task.script)];
  }

  const argv = task.argv as string[];

  return forwarding ? (task.targetedArgv ?? argv) : argv;
}

export function planTask(
  manifest: Manifest,
  model: ComposeModel,
  taskId: string,
  forwarded: string[],
): OperationResult<TaskPlan> {
  const requested = manifest.tasks[taskId];

  if (!requested) {
    return fail('task_unknown');
  }

  if (forwarded.length && requested.forwardArgs !== 'append') {
    return fail('task_arguments_not_allowed');
  }

  const graph = Object.fromEntries(
    Object.entries(manifest.tasks).map(([id, task]) => [id, task.dependsOn]),
  );

  const { shardSetup, shardTeardown } = requested.parallel ?? {};
  const shardSteps = [shardSetup, shardTeardown].filter((id) => id !== undefined);

  // The dependencies of the shard setup and teardown run once with the task's own, before any
  // shard, and the requested task stays last.
  const order = closure(
    [...shardSteps.flatMap((id) => manifest.tasks[id]?.dependsOn ?? []), taskId],
    graph,
  );

  if (!order.success) {
    return order;
  }

  const builds = new Set<string>();
  const repositories = new Set<string>();

  function planned(id: string, extraArguments: string[]): OperationResult<PlannedTask> {
    const task = manifest.tasks[id];

    if (!task) {
      return fail('task_unknown');
    }

    const prerequisites = plan(manifest, model, task.requires);
    const requirements = plan(manifest, model, [task.service, ...task.requires]);

    if (!prerequisites.success) {
      return prerequisites;
    }

    if (!requirements.success) {
      return requirements;
    }

    requirements.data.builds.forEach((service) => {
      builds.add(service);
    });

    requirements.data.repositories.forEach((repository) => {
      repositories.add(repository);
    });

    const command = commandOf(task, extraArguments.length > 0);

    return succeed({
      id,
      service: task.service,
      mode: task.mode,
      interactive: task.interactive ?? false,
      argv: [...command, ...extraArguments],
      prerequisites: prerequisites.data.runtime,
      parallel: task.parallel ?? null,
    });
  }

  const tasks: PlannedTask[] = [];

  for (const id of [...order.data.filter((entry) => entry !== taskId), taskId]) {
    const entry = planned(id, id === taskId ? forwarded : []);

    if (!entry.success) {
      return entry;
    }

    tasks.push(entry.data);
  }

  const shardStep = (id: string | undefined): OperationResult<PlannedTask | null> =>
    id === undefined ? succeed(null) : planned(id, []);

  const setup = shardStep(shardSetup);
  const teardown = shardStep(shardTeardown);

  if (!setup.success) {
    return setup;
  }

  if (!teardown.success) {
    return teardown;
  }

  return succeed({
    tasks,
    shardSetup: setup.data,
    shardTeardown: teardown.data,
    builds: [...builds],
    repositories: [...repositories],
    startupRoots: [...manifest.defaults.services],
  });
}
