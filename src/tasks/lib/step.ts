// One step of a run: its environment, then inside its running service or in a one-off
// container, with the limits its task declares.
import { resolve } from '@std/path';
import { reject } from '@/core/operation.ts';
import { onSystemError } from '@/core/system-error.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { Exec } from '@/tasks/operations/exec.ts';
import { loadEnvironmentFiles, resolveTaskEnvironment } from '@/tasks/lib/environment.ts';
import {
  hostOf,
  type Invocation,
  type PlannedTask,
  type RunState,
  type StepOptions,
} from '@/tasks/lib/run-state.ts';
import { runContainer } from '@/tasks/lib/step-container.ts';
import { writeShardLimits } from '@/tasks/shard-limits.ts';

// design.md §15.2: task files are relative to the task repository, inferred only when exactly
// one repository maps to the task service, otherwise to the manifest directory.
function environmentDirectory({ project, manifest }: DerivedContext, taskId: string): string {
  const task = manifest.tasks[taskId];
  const mapped = manifest.services[task.service]?.repositories ?? [];
  const repository = task.repository ?? (mapped.length === 1 ? mapped[0] : null);

  return repository
    ? resolve(project.root, manifest.repositories[repository].path)
    : project.directory;
}

// The task's own environment: its files in order, then its inline values.
async function taskEnvironment(
  context: DerivedContext,
  task: PlannedTask,
): Promise<Record<string, string>> {
  const definition = context.manifest.tasks[task.id];
  const directory = environmentDirectory(context, task.id);

  const files = await loadEnvironmentFiles(
    definition.environmentFiles.map((file) => resolve(directory, file)),
  );

  return resolveTaskEnvironment({
    service: {},
    files,
    inline: definition.environment,
    bindings: {},
  }).overrides;
}

export async function runTask(
  state: RunState,
  context: DerivedContext,
  invocation: Invocation,
  task: PlannedTask,
  options: StepOptions = {},
): Promise<void> {
  const definition = context.manifest.tasks[task.id];
  const timeoutMs = definition.timeoutSeconds * 1000;
  const environment = await taskEnvironment(context, task);

  const cpus = definition.parallel?.cpus ?? definition.cpus;

  const variables = {
    ...environment,
    ...options.environment,
    ...(cpus === undefined ? {} : { ACE_TASK_CPUS: String(Math.max(1, Math.floor(cpus))) }),
  };

  if (task.mode === 'exec') {
    const { compose, inspection } = options.steps ?? state.live;

    return Exec.execute({
      compose,
      inspection,
      invocation,
      composeProject: context.composeProject,
      service: task.service,
      argv: task.argv,
      environment: variables,
      interactive: task.interactive,
      timeoutMs,
      linePrefix: options.linePrefix,
      until: options.until,
    });
  }

  // Shards already have their per-shard override. Ordinary run tasks need the same limits,
  // isolated from the invocation used to start prerequisites and long-running services.
  if (cpus === undefined || definition.parallel) {
    return runContainer(state, context, invocation, task, variables, timeoutMs, options);
  }

  const folder = await Deno.makeTempDir({
    dir: hostOf(state).temporaryFolder,
    prefix: 'ace-task-limits-',
  }).catch(onSystemError(null));

  if (!folder) {
    return reject('task_limits_unwritable');
  }

  try {
    const limits = await writeShardLimits({
      directory: folder,
      service: task.service,
      cpus,
      memoryBytes: definition.memoryBytes ?? null,
    }).catch(onSystemError(null));

    if (!limits) {
      return reject('task_limits_unwritable');
    }

    return await runContainer(
      state,
      context,
      { ...invocation, prefix: [...invocation.prefix, ...limits.composeArguments] },
      task,
      variables,
      timeoutMs,
      options,
    );
  } finally {
    await Deno.remove(folder, { recursive: true }).catch(() => {});
  }
}
