import { resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { resolveTaskEnvironment } from '@/tasks/lib/environment.ts';
import type { CleanupClock, Invocation, PlannedTask, RunNotes, Steps } from '@/tasks/runState.ts';
import { Exec } from '@/tasks/operations/exec.ts';
import { RunContainer } from '@/tasks/operations/runContainer.ts';
import { loadEnvironmentFiles } from '@/tasks/queries/environmentFiles.ts';
import { writeTempFile } from '@/infrastructure/tempFiles.ts';
import { shardLimitArguments, shardLimitFile } from '@/tasks/lib/shardLimitOverride.ts';

// What every step of one run shares.
export type StepScope = {
  // Built on a signal the caller never aborts: the watch and the cleanup of a one-off container.
  docker: Docker;
  cleanup: CleanupClock;
  // Step containers started so far, which tells apart the names of a run's steps.
  names: { next: number };
  // Where the step reports what it did on the way.
  notes: RunNotes;
  // The run owner's path, which a one-off container carries as a label.
  owner: string;
  // The task the run was asked for, which every step's container carries as a label.
  task: string;
  // Where a step that declares cpus writes the file with its limits.
  temporaryFolder: string;
};

export type RunStepInput = StepScope & {
  // Where the step runs: the run's Compose and inspection, or the ones a cancel does not reach
  // for a teardown.
  steps: Steps;
  // The label value of the step's container, so ending it never ends another step's.
  operationLabel: string;
  context: DerivedContext;
  invocation: Invocation;
  step: PlannedTask;
  // Added to the task's own environment: a shard's ACE_SHARD and ACE_SHARDS.
  environment?: Record<string, string>;
  linePrefix?: string;
  // Ends the step early, as a cancel does: the sharded run's task deadline.
  until?: AbortSignal;
};

/**
 * Tasks.RunStep: runs one step of a run with its environment (its files in order, then its inline
 * values), inside its running service or in a one-off container, with the limits its task
 * declares.
 *
 * @returns Nothing.
 * @error `environment_file_missing`, `permission_required`, `environment_file_unreadable`: an
 *   environment file of the task could not be read; what the dotenv parser refuses passes through.
 * @error `task_limits_unwritable`: the file with the step's limits could not be written.
 * @error Those of `Tasks.Exec` and `Tasks.RunContainer` pass through.
 */
export const RunStep = operation({
  name: 'Tasks.RunStep',
  context: ({ operationLabel, step }: RunStepInput) => ({ operationLabel, task: step.id }),
  validate,
  process,
});

// The task's own environment: its files in order, then its inline values.
async function validate({ context, step }: RunStepInput): Promise<Record<string, string>> {
  const definition = context.manifest.tasks[step.id];
  const directory = environmentDirectory(context, step.id);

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

async function process(input: RunStepInput, environment: Record<string, string>): Promise<void> {
  const { context, invocation, step: task } = input;
  const definition = context.manifest.tasks[task.id];
  const timeoutMs = definition.timeoutSeconds * 1000;

  const cpus = definition.parallel?.cpus ?? definition.cpus;

  const variables = {
    ...environment,
    ...input.environment,
    ...(cpus === undefined ? {} : { ACE_TASK_CPUS: String(Math.max(1, Math.floor(cpus))) }),
  };

  if (task.mode === 'exec') {
    const { compose, inspection } = input.steps;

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
      linePrefix: input.linePrefix,
      until: input.until,
    });
  }

  // Shards already have their per-shard override. Ordinary run tasks need the same limits,
  // isolated from the invocation used to start prerequisites and long-running services.
  if (cpus === undefined || definition.parallel) {
    return RunContainer.execute(containerOf(input, invocation, variables, timeoutMs));
  }

  const folder = await Deno.makeTempDir({
    dir: input.temporaryFolder,
    prefix: 'ace-task-limits-',
  }).catch(onSystemError(null));

  if (!folder) {
    return reject('task_limits_unwritable');
  }

  try {
    const limits = await writeTempFile({
      directory: folder,
      ...shardLimitFile({
        service: task.service,
        cpus,
        memoryBytes: definition.memoryBytes ?? null,
      }),
    }).catch(onSystemError(null));

    if (!limits) {
      return reject('task_limits_unwritable');
    }

    const limited = {
      ...invocation,
      prefix: [...invocation.prefix, ...shardLimitArguments(limits.path)],
    };

    return await RunContainer.execute(containerOf(input, limited, variables, timeoutMs));
  } finally {
    await Deno.remove(folder, { recursive: true }).catch(() => {});
  }
}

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

function containerOf(
  input: RunStepInput,
  invocation: Invocation,
  environment: Record<string, string>,
  timeoutMs: number,
) {
  const { steps, docker, cleanup, names, notes, owner, task, operationLabel, context, step } =
    input;

  return {
    compose: steps.compose,
    docker,
    cleanup,
    names,
    notes,
    owner,
    task,
    operationLabel,
    composeProject: context.composeProject,
    invocation,
    step,
    environment,
    timeoutMs,
    linePrefix: input.linePrefix,
    until: input.until,
  };
}
