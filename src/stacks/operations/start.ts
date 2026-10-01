import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type StartInput = {
  project: Project;
  workspace: Workspace | null;
  services: string[];
};

type StartOutput = { exitCode: number | null };

function validate({ workspace }: StartInput): string[] {
  const errors: string[] = [];

  if (!workspace) {
    errors.push('workspace_not_found');
  }

  return errors;
}

export function createStart({
  state,
  compose,
  trace,
  signal,
}: {
  state: State;
  compose: Compose;
  trace: Trace;
  signal: AbortSignal;
}) {
  const operationId = trace.invocationId;

  async function apply({
    project,
    workspace,
    services,
  }: StartInput & { workspace: Workspace }): Promise<OperationResult<StartOutput>> {
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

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

    const declared = Object.keys(prepared.data.model.services);

    if (services.length && services.some((service) => !declared.includes(service))) {
      return fail('service_unknown');
    }

    // Run `compose up` in foreground (stream) mode — no `-d`.
    // stdin/stdout/stderr are inherited through the ProcessRunner's `stream` output mode.
    const result = await compose.command({
      invocation: prepared.data,
      argv: ['up', ...services],
      stream: true,
      stdin: 'inherit',
      // Attached mode has no wall-clock deadline; it ends on child exit or cancellation.
      timeoutMs: null,
    });

    if (!result.success) {
      return result;
    }

    // Propagate the exact child exit code.
    const { exitCode } = result.data;

    if (exitCode !== 0) {
      return failWithDetails('compose_failed', {
        stderr: result.data.stderr,
        exitCode: result.data.exitCode,
      });
    }

    return succeed({ exitCode: 0 });
  }

  return operation<StartInput, StartOutput>('Stacks.Start', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;
    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}

type Compose = ReturnType<typeof createCompose>;
