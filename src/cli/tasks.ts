import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { generateOwnershipLabels } from '@/stacks/ownership.ts';
import { createExec } from '@/tasks/operations/exec.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { requiresDataDeletion } from '@/tasks/validation.ts';
import type { Workspace } from '@/workspaces/schemas.ts';
import type { Arguments } from './arguments.ts';

type TaskCommand = {
  input: Arguments;
  project: Project;
  workspace: Workspace | null;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  installationId?: string;
};

type TaskRunCommand = TaskCommand & { task: string };

// An ad-hoc exec is user-driven, so it gets the longest timeout a declared task may have.
const execTimeoutMs = 86400 * 1000;

// Determines whether a destructive task is authorized for execution.
// Returns null when the task should proceed, or an error id when refused.
function authorizeDestructive(
  input: Arguments,
  workspace: Workspace | null,
  installationId: string,
): OperationResult<null> {
  // Without the flag, no destructive authorization.
  if (!input['allow-destructive']) {
    return fail('data_deletion_not_authorized');
  }

  // The workspace must have been explicitly selected via -w/--workspace.
  // input.workspace is set only when the user passed -w or --workspace explicitly;
  // it is undefined when workspace was inferred from cwd, environment variable, or default.
  if (input.workspace === undefined) {
    return fail('data_deletion_not_authorized');
  }

  // For non-default workspaces, the flag + explicit selection is sufficient.
  if (workspace && workspace.name !== 'default') {
    return succeed(null);
  }

  // For default workspaces, require interactive confirmation.
  // When stdin is not a TTY or in --json mode, refuse with confirmation_required.
  if (input.json) {
    return fail('confirmation_required');
  }

  try {
    const isTTY = Deno.stdin.isTerminal();

    if (!isTTY) {
      return fail('confirmation_required');
    }
  } catch {
    // If we cannot check TTY status, refuse conservatively.
    return fail('confirmation_required');
  }

  // Interactive confirmation: prompt the user with installation and workspace names.
  const prompt = `Destructive task on default workspace of installation ${installationId}. Confirm? [y/N]: `;

  Deno.stderr.writeSync(new TextEncoder().encode(prompt));

  try {
    const buffer = new Uint8Array(32);
    const n = Deno.stdin.readSync(buffer);

    if (!n) {
      return fail('confirmation_required');
    }

    const answer = new TextDecoder().decode(buffer.subarray(0, n)).trim().toLowerCase();

    if (answer !== 'y' && answer !== 'yes') {
      return fail('confirmation_required');
    }

    return succeed(null);
  } catch {
    // If reading fails, refuse conservatively.
    return fail('confirmation_required');
  }
}

export function runTask({
  input,
  task,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
  installationId,
}: TaskRunCommand): Promise<OperationResult<unknown>> {
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });
  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });
  // Cleanup must still run after the caller's signal aborts the task.
  const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });

  const destructive = requiresDataDeletion(project.manifest, task);

  if (destructive) {
    const authorization = authorizeDestructive(input, workspace, installationId ?? '');

    if (!authorization.success) {
      return Promise.resolve(authorization);
    }
  }

  return createRun({ state, compose, inspection, cleanupDocker, trace, signal }).execute({
    project,
    workspace,
    task,
    forwarded: input.forwarded,
    dataDeletion: destructive,
    json: input.json,
  });
}

export async function runExec({
  input,
  project,
  workspace,
  state,
  trace,
  runner,
  signal,
}: TaskCommand): Promise<OperationResult<unknown>> {
  const [, service] = input.command;

  if (!workspace) {
    return fail('workspace_not_found');
  }

  const registry = await state.read();

  if (!registry.success) {
    return registry;
  }

  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });

  const prepared = await compose.prepare({
    project,
    workspace,
    reservations: registry.data.reservations.filter(
      (reservation) => reservation.workspaceId === workspace.id,
    ),
  });

  if (!prepared.success) {
    return prepared;
  }

  const { model, ...invocation } = prepared.data;

  if (!model.services[service]) {
    return fail('service_unknown');
  }

  const inspection = createDockerInspection({ docker: createDocker({ runner, signal }), signal });

  const result = await createExec({ compose, inspection, trace }).execute({
    invocation,
    workspace,
    ownership: generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    ),
    service,
    argv: input.forwarded,
    environment: {},
    timeoutMs: execTimeoutMs,
  });

  return result.success ? succeed({ service }) : result;
}
