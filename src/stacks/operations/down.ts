import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { generateOwnershipLabels, refuseForeignByLabel } from '@/stacks/ownership.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type DownInput = {
  project: Project;
  workspace: Workspace | null;
};

type DownOutput = { preservedVolumes: string[]; missingVolumes: string[] };

// Down removes containers and networks only. Volumes are never passed -v/--volumes.
const downArguments = ['down', '--remove-orphans'];

function validate({ workspace }: DownInput): string[] {
  return workspace ? [] : ['workspace_not_found'];
}

function persistentVolumes(
  project: Project,
  model: ComposeModel,
  composeProject: string,
): string[] {
  return Object.entries(model.volumes)
    .filter(([key, volume]) => {
      const declared = project.manifest.resources.volumes[key];

      return !volume.external && (declared?.persistent ?? true);
    })
    .map(([key, volume]) => volume.name ?? `${composeProject}_${key}`);
}

export function createDown({
  state,
  compose,
  docker,
  inspection,
  trace,
  signal,
}: {
  state: State;
  compose: Compose;
  docker: Docker;
  inspection: DockerInspection;
  trace: Trace;
  signal: AbortSignal;
}) {
  const operationId = trace.invocationId;
  const { report } = trace;

  // Read-only diagnosis: a missing persistent volume is reported, never recreated.
  async function diagnoseVolumes(names: string[]): Promise<OperationResult<DownOutput>> {
    const preservedVolumes: string[] = [];
    const missingVolumes: string[] = [];

    for (const name of names) {
      const inspected = await docker.inspect('volume', name);

      if (!inspected.success) {
        return inspected;
      }

      if (inspected.data) {
        preservedVolumes.push(name);
      } else {
        missingVolumes.push(name);
      }
    }

    return succeed({ preservedVolumes, missingVolumes });
  }

  async function apply({
    project,
    workspace,
  }: DownInput & { workspace: Workspace }): Promise<OperationResult<DownOutput>> {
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

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    for (const kind of ['container', 'network'] as const) {
      const foreign = await refuseForeignByLabel({
        inspection,
        kind,
        composeProject: workspace.composeProject,
        ownership,
      });

      if (!foreign.success) {
        return foreign;
      }
    }

    const target = workspace.composeProject;
    await state.journal(operationId, 'down', target, 'intent');
    const removed = await compose.command({ invocation: prepared.data, argv: downArguments });

    if (!removed.success) {
      await state.journal(operationId, 'down', target, 'failed', removed.errors);

      return removed;
    }

    if (!processSucceeded(removed.data)) {
      report.childExitCode = removed.data.exitCode;
      await state.journal(operationId, 'down', target, 'failed', ['compose_failed']);

      return failWithDetails('compose_failed', removed.data);
    }

    await state.journal(operationId, 'down', target, 'completed');

    const volumes = await diagnoseVolumes(
      persistentVolumes(project, prepared.data.model, workspace.composeProject),
    );

    if (volumes.success && volumes.data.missingVolumes.length) {
      report.diagnostics = volumes.data.missingVolumes.map((volume) => ({
        id: 'volume_missing',
        volume,
      }));
    }

    return volumes;
  }

  return operation<DownInput, DownOutput>('Stacks.Down', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;
    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}
