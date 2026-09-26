import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { generateOwnershipLabels, refuseForeignByLabel } from '@/stacks/ownership.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type StopInput = {
  project: Project;
  workspace: Workspace | null;
  services: string[];
};

type StopOutput = { services: string[] };

function validate({ workspace }: StopInput): string[] {
  return workspace ? [] : ['workspace_not_found'];
}

export function createStop({
  state,
  compose,
  inspection,
  trace,
  signal,
}: {
  state: State;
  compose: Compose;
  inspection: DockerInspection;
  trace: Trace;
  signal: AbortSignal;
}) {
  const operationId = trace.invocationId;
  const { report } = trace;

  async function apply({
    project,
    workspace,
    services,
  }: StopInput & { workspace: Workspace }): Promise<OperationResult<StopOutput>> {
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

    if (services.some((service) => !declared.includes(service))) {
      return fail('service_unknown');
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    const foreign = await refuseForeignByLabel({
      inspection,
      kind: 'container',
      composeProject: workspace.composeProject,
      ownership,
    });

    if (!foreign.success) {
      return foreign;
    }

    const target = services.length ? services.join(',') : workspace.composeProject;
    await state.journal(operationId, 'stop', target, 'intent');

    const stopped = await compose.command({
      invocation: prepared.data,
      argv: ['stop', ...services],
    });

    if (!stopped.success) {
      await state.journal(operationId, 'stop', target, 'failed', stopped.errors);

      return stopped;
    }

    if (!processSucceeded(stopped.data)) {
      report.childExitCode = stopped.data.exitCode;
      await state.journal(operationId, 'stop', target, 'failed', ['compose_failed']);

      return failWithDetails('compose_failed', stopped.data);
    }

    await state.journal(operationId, 'stop', target, 'completed');

    return succeed({ services: services.length ? services : declared });
  }

  return operation<StopInput, StopOutput>('Stacks.Stop', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;
    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}
