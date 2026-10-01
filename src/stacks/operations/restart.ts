import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type RestartInput = {
  project: Project;
  workspace: Workspace | null;
  services: string[];
};

type RestartOutput = { services: string[] };

function validate({ workspace }: RestartInput): string[] {
  const errors: string[] = [];

  if (!workspace) {
    errors.push('workspace_not_found');
  }

  return errors;
}

export function createRestart({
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
  }: RestartInput & { workspace: Workspace }): Promise<OperationResult<RestartOutput>> {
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

    // Single `docker compose restart [services]` command — no stop/rm/up recreation.
    const restarted = await compose.command({
      invocation: prepared.data,
      argv: ['restart', ...services],
    });

    if (!restarted.success) {
      return restarted;
    }

    const restartedServices = services.length ? services : declared;

    return succeed({ services: restartedServices });
  }

  return operation<RestartInput, RestartOutput>('Stacks.Restart', trace, async (input) => {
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
