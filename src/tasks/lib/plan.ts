import { scriptCommand } from '@/infrastructure/scriptCommand.ts';
import { reject } from '@/core/operation.ts';
import type { Manifest, Parallel } from '@/projects/schemas.ts';
import { PlanServices } from '@/stacks/operations/planServices.ts';
import { closure } from '@/core/graph.ts';
import { type ComposeModel } from '@/docker/docker.ts';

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

export type TaskPlan = {
  // Run in this order, once; the requested task is last.
  tasks: PlannedTask[];
  // For a requested task that runs in shards: what runs before and after each shard.
  shardSetup: PlannedTask | null;
  shardTeardown: PlannedTask | null;
  builds: string[];
  repositories: string[];
  startupRoots: string[];
};

// The command a task runs: its argv, or its script.
function commandOf(task: Manifest['tasks'][string], forwarding: boolean): string[] {
  if (task.script !== undefined) {
    return [scriptCommand(task.script)];
  }

  const argv = task.argv as string[];

  return forwarding ? (task.targetedArgv ?? argv) : argv;
}

// What running a task takes: its dependencies in order, its shard steps, the images to build and
// the services to start. Rejects with `task_unknown`, `task_arguments_not_allowed`,
// `dependency_cycle`, `reference_unknown` or what the stack's plan refuses.
export async function planTask(
  manifest: Manifest,
  model: ComposeModel,
  taskId: string,
  forwarded: string[],
): Promise<TaskPlan> {
  const requested = manifest.tasks[taskId];

  if (!requested) {
    return reject('task_unknown');
  }

  if (forwarded.length && requested.forwardArgs !== 'append') {
    return reject('task_arguments_not_allowed');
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

  const builds = new Set<string>();
  const repositories = new Set<string>();

  const tasks: PlannedTask[] = [];

  for (const id of [...order.filter((entry) => entry !== taskId), taskId]) {
    tasks.push(
      await planned(id, id === taskId ? forwarded : [], manifest, model, builds, repositories),
    );
  }

  return {
    tasks,
    shardSetup: await shardStep(shardSetup, manifest, model, builds, repositories),
    shardTeardown: await shardStep(shardTeardown, manifest, model, builds, repositories),
    builds: [...builds],
    repositories: [...repositories],
    startupRoots: [...manifest.defaults.services],
  };
}

async function planned(
  id: string,
  extraArguments: string[],
  manifest: Manifest,
  model: ComposeModel,
  builds: Set<string>,
  repositories: Set<string>,
): Promise<PlannedTask> {
  const task = manifest.tasks[id];

  if (!task) {
    return reject('task_unknown');
  }

  const prerequisites = await PlanServices.execute({ manifest, model, roots: task.requires });

  const requirements = await PlanServices.execute({
    manifest,
    model,
    roots: [task.service, ...task.requires],
  });

  requirements.builds.forEach((service) => {
    builds.add(service);
  });

  requirements.repositories.forEach((repository) => {
    repositories.add(repository);
  });

  const command = commandOf(task, extraArguments.length > 0);

  return {
    id,
    service: task.service,
    mode: task.mode,
    interactive: task.interactive ?? false,
    argv: [...command, ...extraArguments],
    prerequisites: prerequisites.runtime,
    parallel: task.parallel ?? null,
  };
}

async function shardStep(
  id: string | undefined,
  manifest: Manifest,
  model: ComposeModel,
  builds: Set<string>,
  repositories: Set<string>,
): Promise<PlannedTask | null> {
  return id === undefined ? null : planned(id, [], manifest, model, builds, repositories);
}
