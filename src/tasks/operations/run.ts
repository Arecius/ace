import { resolve } from '@std/path';
import {
  fail,
  failWithDetails,
  type OperationResult,
  succeed,
  toolFailure,
} from '@/core/operation.ts';
import {
  environmentArguments,
  loadEnvironmentFiles,
  resolveTaskEnvironment,
} from '@/environment/precedence.ts';
import type { Compose, ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { generateOperationLabels } from '@/stacks/ownership.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { planTask } from '@/tasks/plan.ts';
import { requiresTerminal } from '@/tasks/validation.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type RunInput = {
  context: DerivedContext;
  task: string;
  forwarded: string[];
  // The caller shares a JSON channel with the child, which a terminal task cannot do.
  json?: boolean;
};

export type RunOutput = {
  task: string;
  completed: string[];
};

type TaskPlan = Extract<ReturnType<typeof planTask>, { success: true }>['data'];

type PlannedTask = TaskPlan['tasks'][number];

type Invocation = Omit<ComposeInvocation, 'model'>;

const interruptions = ['operation_timeout', 'operation_cancelled'];

function validate({ context, task, forwarded, json = false }: RunInput): string[] {
  const { manifest } = context;
  const definition = manifest.tasks[task];

  if (!definition) {
    return ['task_unknown'];
  }

  if (forwarded.length && definition.forwardArgs !== 'append') {
    return ['task_arguments_not_allowed'];
  }

  return json && requiresTerminal(manifest, task) ? ['interactive_json_not_allowed'] : [];
}

function interrupted(errors: string[]): boolean {
  return errors.some((error) => interruptions.includes(error));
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

export function createRun({
  compose,
  inspection,
  cleanupDocker,
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupDocker: Docker;
  trace: Trace;
}) {
  const operationId = trace.invocationId;
  const { report } = trace;
  const Exec = createExec({ compose, inspection, trace });

  async function runCompose(
    invocation: Invocation,
    argv: string[],
  ): Promise<OperationResult<void>> {
    const result = await compose.command({ invocation, argv });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return toolFailure('docker compose', 'compose_failed', result.data);
    }

    return succeed(undefined);
  }

  // Builds owners and starts only the runtime closure of declared prerequisites.
  async function startPrerequisites(
    invocation: Invocation,
    planned: TaskPlan,
  ): Promise<OperationResult<void>> {
    const prerequisites = [...new Set(planned.tasks.flatMap((task) => task.prerequisites))];

    if (planned.builds.length) {
      const built = await runCompose(invocation, ['build', ...planned.builds]);

      if (!built.success) {
        return built;
      }
    }

    if (!prerequisites.length) {
      return succeed(undefined);
    }

    return runCompose(invocation, ['up', '-d', '--wait', ...prerequisites]);
  }

  // Removes only containers that carry this operation's label and belong to the derived project.
  async function removeOwnedContainers(composeProject: string): Promise<boolean> {
    const filter = `label=dev.ace.operation=${operationId}`;
    const listed = await cleanupDocker.command(['ps', '--all', '--quiet', '--filter', filter]);

    if (!listed.success || !processSucceeded(listed.data)) {
      return false;
    }

    const ids = listed.data.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);

    const removed: string[] = [];
    report.removedContainers = removed;

    for (const id of ids) {
      const inspected = await cleanupDocker.inspect('container', id);

      if (!inspected.success) {
        return false;
      }

      const labels = inspected.data?.Config?.Labels ?? inspected.data?.Labels ?? {};

      if (labels['com.docker.compose.project'] === composeProject) {
        const removal = await cleanupDocker.command(['rm', '--force', id]);

        if (!removal.success || !processSucceeded(removal.data)) {
          return false;
        }

        removed.push(id);
      }
    }

    return true;
  }

  async function runContainer(
    context: DerivedContext,
    invocation: Invocation,
    task: PlannedTask,
    environment: Record<string, string>,
    timeoutMs: number,
  ): Promise<OperationResult<void>> {
    const labelArguments = Object.entries(generateOperationLabels(operationId)).flatMap(
      ([key, value]) => ['--label', `${key}=${value}`],
    );

    const argv = [
      'run',
      '--rm',
      '--no-deps',
      ...(task.interactive ? [] : ['-T']),
      ...environmentArguments(environment),
      ...labelArguments,
      task.service,
      ...task.argv,
    ];

    const result = await compose.command(
      task.interactive
        ? { invocation, argv, stdin: 'inherit', output: 'inherit', timeoutMs: null }
        : { invocation, argv, stream: true, timeoutMs },
    );

    if (!result.success) {
      if (!interrupted(result.errors)) {
        return result;
      }

      if (await removeOwnedContainers(context.composeProject)) {
        return result;
      }

      report.cleanupComplete = false;

      return fail(...result.errors, 'cleanup_incomplete');
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;

      return failWithDetails('task_failed', { stderr: '', exitCode: result.data.exitCode });
    }

    return succeed(undefined);
  }

  // The task's own environment: its files in order, then its inline values.
  async function taskEnvironment(
    context: DerivedContext,
    task: PlannedTask,
  ): Promise<OperationResult<Record<string, string>>> {
    const definition = context.manifest.tasks[task.id];
    const directory = environmentDirectory(context, task.id);

    const files = await loadEnvironmentFiles(
      definition.environmentFiles.map((file) => resolve(directory, file)),
    );

    if (!files.success) {
      return files;
    }

    return succeed(
      resolveTaskEnvironment({
        service: {},
        files: files.data,
        inline: definition.environment,
        bindings: {},
      }).overrides,
    );
  }

  async function runTask(
    context: DerivedContext,
    invocation: Invocation,
    task: PlannedTask,
  ): Promise<OperationResult<void>> {
    const timeoutMs = context.manifest.tasks[task.id].timeoutSeconds * 1000;
    const environment = await taskEnvironment(context, task);

    if (!environment.success) {
      return environment;
    }

    if (task.mode === 'exec') {
      return Exec.execute({
        invocation,
        composeProject: context.composeProject,
        service: task.service,
        argv: task.argv,
        environment: environment.data,
        interactive: task.interactive,
        timeoutMs,
      });
    }

    return runContainer(context, invocation, task, environment.data, timeoutMs);
  }

  return operation<RunInput, RunOutput>('Tasks.Run', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { context, task, forwarded } = input;
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const { model, ...invocation } = prepared.data;
    const planned = planTask(context.manifest, model, task, forwarded);

    if (!planned.success) {
      return planned;
    }

    const order = planned.data.tasks.map((entry) => entry.id);
    const completed: string[] = [];
    report.task = task;
    report.order = order;
    report.completed = completed;
    report.halted = order;
    report.cleanupComplete = true;

    const started = await startPrerequisites(invocation, planned.data);

    if (!started.success) {
      return started;
    }

    for (const entry of planned.data.tasks) {
      const result = await runTask(context, invocation, entry);

      if (!result.success) {
        report.halted = order.slice(order.indexOf(entry.id) + 1);

        return result;
      }

      completed.push(entry.id);
    }

    report.halted = [];

    return succeed({ task, completed });
  });
}
