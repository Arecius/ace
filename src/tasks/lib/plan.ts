import { scriptCommand } from '@/infrastructure/scriptCommand.ts';
import { reject } from '@/core/operation.ts';
import type { Manifest, Parallel } from '@/projects/schemas.ts';
import { PlanServices } from '@/stacks/operations/planServices.ts';
import { closure } from '@/core/graph.ts';
import { type ComposeModel } from '@/docker/docker.ts';
import { type HostMount, type HostPlace, resolveHostFiles } from '@/tasks/lib/hostFiles.ts';

export type PlannedTask = {
  id: string;
  service: string;
  mode: 'run' | 'exec';
  interactive: boolean;
  argv: string[];
  prerequisites: string[];
  // For a task that declares `hostFiles`: what of the machine its container sees.
  mounts?: HostMount[];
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

// Where a task's arguments are looked for on the machine, and the folders its container has.
export function hostPlace(
  context: { workspaceRoot: string; repositoryRoots: string[] },
  directory: string | undefined,
): HostPlace {
  return {
    directory: directory ?? context.workspaceRoot,
    inside: [context.workspaceRoot, ...context.repositoryRoots],
  };
}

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
// `dependency_cycle`, `reference_unknown`, `host_file_path_invalid` or what the stack's plan
// refuses.
export async function planTask(
  manifest: Manifest,
  model: ComposeModel,
  taskId: string,
  forwarded: string[],
  place: HostPlace,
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

  for (const id of order.filter((entry) => entry !== taskId)) {
    tasks.push(await planned(id, [], manifest, model, builds, repositories));
  }

  const last = await planned(taskId, forwarded, manifest, model, builds, repositories);

  tasks.push(
    requested.hostFiles ? await withHostFiles(last, forwarded, place, requested.hostFiles) : last,
  );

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

// The requested task with its arguments that are files of the machine mounted at their own path.
async function withHostFiles(
  task: PlannedTask,
  forwarded: string[],
  place: HostPlace,
  access: 'readOnly' | 'readWrite',
): Promise<PlannedTask> {
  const resolved = await resolveHostFiles(forwarded, place, access === 'readOnly');
  const command = forwarded.length ? task.argv.slice(0, -forwarded.length) : task.argv;

  return { ...task, argv: [...command, ...resolved.forwarded], mounts: resolved.mounts };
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
