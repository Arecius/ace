import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Manifest, Parallel } from '@/projects/schemas.ts';
import { plan, type ComposeModel } from '@/stacks/plan.ts';
import { closure } from '@/workspaces/selection.ts';

type PlannedTask = {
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
  tasks: PlannedTask[];
  builds: string[];
  repositories: string[];
  startupRoots: string[];
};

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

  const order = closure([taskId], graph);

  if (!order.success) {
    return order;
  }

  const tasks: PlannedTask[] = [];
  const builds = new Set<string>();
  const repositories = new Set<string>();

  for (const id of order.data) {
    const task = manifest.tasks[id];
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

    const extraArguments = id === taskId ? forwarded : [];
    const command = commandOf(task, extraArguments.length > 0);

    tasks.push({
      id,
      service: task.service,
      mode: task.mode,
      interactive: task.interactive ?? false,
      argv: [...command, ...extraArguments],
      prerequisites: prerequisites.data.runtime,
      parallel: task.parallel ?? null,
    });
  }

  return succeed({
    tasks,
    builds: [...builds],
    repositories: [...repositories],
    startupRoots: [...manifest.defaults.services],
  });
}
