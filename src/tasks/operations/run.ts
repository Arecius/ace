import { dirname, resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { loadEnvironmentFiles, resolveTaskEnvironment } from '@/environment/precedence.ts';
import { withOverride } from '@/environment/override.ts';
import { redact } from '@/environment/redaction.ts';
import type { Compose, ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import {
  generateOperationLabels,
  generateOwnershipLabels,
  mergeLabels,
  owns,
  type OwnershipLabels,
} from '@/stacks/ownership.ts';
import { ComposeSchema, type ComposeModel } from '@/stacks/plan.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { planTask } from '@/tasks/plan.ts';
import { type Freshness, requiresTerminal, validateTaskEffects } from '@/tasks/validation.ts';
import { endpointURL } from '@/workspaces/identity.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Reservation, Workspace } from '@/workspaces/schemas.ts';

type RunInput = {
  project: Project;
  workspace: Workspace | null;
  task: string;
  forwarded: string[];
  dataDeletion?: boolean;
  freshness?: Freshness;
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

type TaskContext = {
  project: Project;
  workspace: Workspace;
  reservations: Reservation[];
  invocation: Invocation;
  model: ComposeModel;
  ownership: OwnershipLabels;
};

const interruptions = ['operation_timeout', 'operation_cancelled'];

function validate({
  project,
  workspace,
  task,
  forwarded,
  dataDeletion = false,
  freshness = 'unknown',
  json = false,
}: RunInput): string[] {
  if (!workspace) {
    return ['workspace_not_found'];
  }

  const definition = project.manifest.tasks[task];

  if (!definition) {
    return ['task_unknown'];
  }

  if (forwarded.length && definition.forwardArgs !== 'append') {
    return ['task_arguments_not_allowed'];
  }

  if (json && requiresTerminal(project.manifest, task)) {
    return ['interactive_json_not_allowed'];
  }

  return validateTaskEffects(project.manifest, task, { dataDeletion, freshness });
}

function inspectedLabels(inspection: Inspection): Record<string, string> {
  return inspection.Config?.Labels ?? inspection.Labels ?? {};
}

function interrupted(errors: string[]): boolean {
  return errors.some((error) => interruptions.includes(error));
}

// design.md §15.2: task files are relative to the task repository, inferred only when exactly
// one repository maps to the task service, otherwise to the manifest directory.
function environmentDirectory(project: Project, workspace: Workspace, taskId: string): string {
  const { manifest } = project;
  const task = manifest.tasks[taskId];
  const mapped = manifest.services[task.service]?.repositories ?? [];
  const repository = task.repository ?? (mapped.length === 1 ? mapped[0] : null);

  if (!repository) {
    return dirname(project.manifestPath);
  }

  return (
    workspace.repositories[repository]?.workspacePath ??
    resolve(project.root, manifest.repositories[repository].path)
  );
}

function serviceEnvironment(model: ComposeModel, service: string): Record<string, string> {
  const entries = Object.entries(model.services[service]?.environment ?? {});

  return Object.fromEntries(
    entries.flatMap(([key, value]) => (value === null ? [] : [[key, String(value)]])),
  );
}

function bindingEnvironment(
  { project, reservations }: TaskContext,
  service: string,
): Record<string, string> {
  const bindings = project.manifest.environmentBindings.filter(
    (binding) => binding.service === service,
  );

  return Object.fromEntries(
    bindings.flatMap((binding) => {
      const url = endpointURL(project.manifest, reservations, binding.endpoint);

      return url === null ? [] : [[binding.variable, url]];
    }),
  );
}

// Compose may render a literal `$` either resolved or re-escaped as `$$`.
function resolvedAs(rendered: unknown, expected: string): boolean {
  return rendered === expected || rendered === expected.replaceAll('$', '$$$$');
}

export function createRun({
  state,
  compose,
  inspection,
  cleanupDocker,
  trace,
  signal,
}: {
  state: State;
  compose: Compose;
  inspection: DockerInspection;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupDocker: Docker;
  trace: Trace;
  signal: AbortSignal;
}) {
  const operationId = trace.invocationId;
  const { report } = trace;
  const Exec = createExec({ compose, inspection, trace });

  const journal = (step: string, target: string, outcome: string, errors: string[] = []) =>
    state.journal(operationId, step, target, outcome, errors);

  async function runCompose(
    invocation: Invocation,
    step: string,
    argv: string[],
  ): Promise<OperationResult<void>> {
    await journal(step, argv.join(' '), 'intent');
    const result = await compose.command({ invocation, argv });

    if (!result.success) {
      await journal(step, argv.join(' '), 'failed', result.errors);

      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;
      await journal(step, argv.join(' '), 'failed', ['compose_failed']);

      return fail('compose_failed');
    }

    await journal(step, argv.join(' '), 'completed');

    return succeed(undefined);
  }

  // Builds owners and starts only the runtime closure of declared prerequisites; saved startup
  // roots are never read or written here.
  async function startPrerequisites(
    invocation: Invocation,
    planned: TaskPlan,
  ): Promise<OperationResult<void>> {
    const prerequisites = [...new Set(planned.tasks.flatMap((task) => task.prerequisites))];

    if (planned.builds.length) {
      const built = await runCompose(invocation, 'task_build', ['build', ...planned.builds]);

      if (!built.success) {
        return built;
      }
    }

    if (!prerequisites.length) {
      return succeed(undefined);
    }

    return runCompose(invocation, 'task_prerequisites', ['up', '-d', '--wait', ...prerequisites]);
  }

  // design.md §15.2: resolve the override through Compose in memory. The rendered model holds
  // secret values, so it is never printed, journaled or returned.
  async function verifyEnvironment(
    invocation: Invocation,
    service: string,
    overrides: Record<string, string>,
  ): Promise<OperationResult<void>> {
    const result = await compose.command({ invocation, argv: ['config', '--format', 'json'] });

    if (!result.success) {
      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;
      trace.output?.(redact(result.data.stderr, Object.values(overrides)));

      return fail('compose_failed');
    }

    let rendered: ComposeModel;

    try {
      const parsed = ComposeSchema.safeParse(JSON.parse(result.data.stdout));

      if (!parsed.success) {
        return fail('compose_output_invalid');
      }

      rendered = parsed.data;
    } catch {
      return fail('compose_output_invalid');
    }

    const environment = rendered.services[service]?.environment ?? {};

    const matches = Object.entries(overrides).every(([key, value]) =>
      resolvedAs(environment[key], value),
    );

    return matches ? succeed(undefined) : fail('environment_mismatch');
  }

  // Removes only containers that carry this operation's label and this workspace's ownership.
  async function removeOwnedContainers(ownership: OwnershipLabels): Promise<boolean> {
    const labels = mergeLabels(ownership, generateOperationLabels(operationId));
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

      if (inspected.data && owns(inspectedLabels(inspected.data), labels)) {
        const removal = await cleanupDocker.command(['rm', '--force', id]);

        if (!removal.success || !processSucceeded(removal.data)) {
          await journal('task_container', id, 'failed', ['cleanup_incomplete']);

          return false;
        }

        await journal('task_container', id, 'removed');
        removed.push(id);
      }
    }

    return true;
  }

  async function runContainer(
    context: TaskContext,
    invocation: Invocation,
    task: PlannedTask,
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
      ...labelArguments,
      task.service,
      ...task.argv,
    ];

    await journal('task', task.id, 'intent');

    const result = await compose.command(
      task.interactive
        ? { invocation, argv, stdin: 'inherit', output: 'inherit', timeoutMs: null }
        : { invocation, argv, stream: true, timeoutMs },
    );

    if (!result.success) {
      await journal('task', task.id, 'failed', result.errors);

      if (!interrupted(result.errors)) {
        return result;
      }

      const cleaned = await removeOwnedContainers(context.ownership);

      if (cleaned) {
        return result;
      }

      report.cleanupComplete = false;

      return fail(...result.errors, 'cleanup_incomplete');
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;
      await journal('task', task.id, 'failed', ['task_failed']);

      return fail('task_failed');
    }

    await journal('task', task.id, 'completed');

    return succeed(undefined);
  }

  async function taskOverrides(
    context: TaskContext,
    task: PlannedTask,
  ): Promise<OperationResult<Record<string, string>>> {
    const definition = context.project.manifest.tasks[task.id];
    const directory = environmentDirectory(context.project, context.workspace, task.id);

    const files = await loadEnvironmentFiles(
      definition.environmentFiles.map((file) => resolve(directory, file)),
    );

    if (!files.success) {
      return files;
    }

    const { overrides } = resolveTaskEnvironment({
      service: serviceEnvironment(context.model, task.service),
      files: files.data,
      inline: definition.environment,
      bindings: bindingEnvironment(context, task.service),
    });

    return succeed(overrides);
  }

  // An override cleanup failure is a cleanup failure of the whole task (Ace exit 6).
  function cleanupFailure(result: OperationResult<void>): OperationResult<void> {
    if (result.success || !result.errors.includes('override_cleanup_failed')) {
      return result;
    }

    report.cleanupComplete = false;
    report.cleanupErrors = ['override_cleanup_failed'];
    const primary = result.errors.filter((error) => error !== 'override_cleanup_failed');

    return fail(...new Set([...primary, 'cleanup_incomplete']));
  }

  async function runTask(context: TaskContext, task: PlannedTask): Promise<OperationResult<void>> {
    const timeoutMs = context.project.manifest.tasks[task.id].timeoutSeconds * 1000;
    const overrides = await taskOverrides(context, task);

    if (!overrides.success) {
      return overrides;
    }

    if (task.mode === 'exec') {
      return Exec.execute({
        invocation: context.invocation,
        workspace: context.workspace,
        ownership: context.ownership,
        service: task.service,
        argv: task.argv,
        environment: overrides.data,
        interactive: task.interactive,
        timeoutMs,
      });
    }

    if (!Object.keys(overrides.data).length) {
      return runContainer(context, context.invocation, task, timeoutMs);
    }

    const result = await withOverride(
      { state, operationId, service: task.service, environment: overrides.data, signal },
      async (path) => {
        const invocation = {
          ...context.invocation,
          prefix: [...context.invocation.prefix, '-f', path],
        };

        const verified = await verifyEnvironment(invocation, task.service, overrides.data);

        return verified.success ? runContainer(context, invocation, task, timeoutMs) : verified;
      },
    );

    return cleanupFailure(result);
  }

  async function apply({
    project,
    workspace: selected,
    task,
    forwarded,
  }: RunInput & { workspace: Workspace }): Promise<OperationResult<RunOutput>> {
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const workspace = registry.data.workspaces[selected.id];

    if (!workspace) {
      return fail('workspace_not_found');
    }

    const reservations = registry.data.reservations.filter(
      (reservation) => reservation.workspaceId === workspace.id,
    );

    const prepared = await compose.prepare({ project, workspace, reservations });

    if (!prepared.success) {
      return prepared;
    }

    const { model, ...invocation } = prepared.data;
    const planned = planTask(project.manifest, model, task, forwarded);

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

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    const context = { project, workspace, reservations, invocation, model, ownership };

    for (const entry of planned.data.tasks) {
      const result = await runTask(context, entry);

      if (!result.success) {
        report.halted = order.slice(order.indexOf(entry.id) + 1);

        return result;
      }

      completed.push(entry.id);
    }

    report.halted = [];

    return succeed({ task, completed });
  }

  return operation<RunInput, RunOutput>('Tasks.Run', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;
    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}
