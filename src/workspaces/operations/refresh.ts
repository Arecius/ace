import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import { validateIsolation } from '@/diagnostics/isolation.ts';
import { generateOwnershipLabels, owns, verifyInputHash } from '@/stacks/ownership.ts';
import type { WorkspaceHost } from '@/workspaces/contracts.ts';
import { allocatePorts, endpointURL } from '@/workspaces/identity.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Registry, Reservation, Workspace } from '@/workspaces/schemas.ts';

type RefreshInput = {
  project: Project;
  workspace: Workspace | null;
  reallocatePorts: boolean;
  // Without apply the operation only reports the impact.
  apply: boolean;
};

type PortChange = { key: string; from: number | null; to: number | null };

type EndpointChange = { key: string; from: string | null; to: string | null };

type RefreshOutput = {
  applied: boolean;
  definition: { recorded: string; current: string; changed: boolean };
  ports: PortChange[];
  endpoints: EndpointChange[];
  running: string[];
  requiresUp: boolean;
  preserved: { volumes: string[]; worktrees: string[] };
};

type Available = (port: number, protocol: 'tcp' | 'udp') => Promise<boolean>;

function validate({ workspace }: RefreshInput): string[] {
  if (!workspace) {
    return ['workspace_not_found'];
  }

  return workspace.state === 'ready' ? [] : ['workspace_not_ready'];
}

function portChanges(before: Reservation[], after: Reservation[]): PortChange[] {
  const keys = [...new Set([...before, ...after].map((reservation) => reservation.key))].sort();

  return keys.flatMap((key) => {
    const from = before.find((reservation) => reservation.key === key)?.port ?? null;
    const to = after.find((reservation) => reservation.key === key)?.port ?? null;

    return from === to ? [] : [{ key, from, to }];
  });
}

function endpointChanges(
  project: Project,
  before: Reservation[],
  after: Reservation[],
): EndpointChange[] {
  return Object.keys(project.manifest.endpoints)
    .sort()
    .flatMap((key) => {
      const from = endpointURL(project.manifest, before, key);
      const to = endpointURL(project.manifest, after, key);

      return from === to ? [] : [{ key, from, to }];
    });
}

/**
 * Deliberate definition refresh and port reallocation (design 16.3, 17.5). It shows the
 * impact first and, only with apply, records the new definition hash and reservations in one
 * registry mutation. It never touches source, worktrees, volumes or containers; `ace up`
 * applies the result.
 */
export function createRefresh({
  state,
  compose,
  inspection,
  inspectHost,
  available,
  trace,
  signal,
}: {
  state: State;
  compose: Compose;
  inspection: DockerInspection;
  inspectHost: () => Promise<OperationResult<WorkspaceHost>>;
  available: Available;
  trace: Trace;
  signal: AbortSignal;
}) {
  const operationId = trace.invocationId;

  function reserve({
    project,
    workspace,
    registry,
    host,
    reallocatePorts,
  }: {
    project: Project;
    workspace: Workspace;
    registry: Registry;
    host: WorkspaceHost;
    reallocatePorts: boolean;
  }): Promise<OperationResult<Reservation[]>> {
    const others = registry.reservations.filter(
      (reservation) => reservation.workspaceId !== workspace.id,
    );

    // Without reallocation, reservations of still-declared keys are kept as they are.
    const kept = reallocatePorts
      ? []
      : registry.reservations.filter(
          (reservation) =>
            reservation.workspaceId === workspace.id && project.manifest.ports[reservation.key],
        );

    return allocatePorts({
      manifest: project.manifest,
      workspaceId: workspace.id,
      reservations: [...others, ...kept],
      daemonId: host.daemonId,
      available: (port, protocol) =>
        host.bindings.some((binding) => binding.port === port && binding.protocol === protocol)
          ? Promise.resolve(false)
          : available(port, protocol),
    });
  }

  async function runningServices(
    project: Project,
    workspace: Workspace,
  ): Promise<OperationResult<string[]>> {
    const listed = await inspection.listByLabel('container', `dev.ace.workspace=${workspace.id}`);

    if (!listed.success) {
      return listed;
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    return succeed(
      listed.data
        .filter(
          (container) =>
            owns(container.Config?.Labels ?? undefined, ownership) &&
            container.State?.Status === 'running',
        )
        .map((container) => container.Config?.Labels?.['com.docker.compose.service'] ?? '')
        .filter(Boolean)
        .sort(),
    );
  }

  // Read-only: computes the impact of the current definition and ports against the registry.
  async function plan({
    project,
    workspace,
    reallocatePorts,
  }: RefreshInput & { workspace: Workspace }): Promise<
    OperationResult<{ output: RefreshOutput; reservations: Reservation[] }>
  > {
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const recorded = registry.data.workspaces[workspace.id];

    if (!recorded) {
      return fail('workspace_not_found');
    }

    const host = await inspectHost();

    if (!host.success) {
      return host;
    }

    const planned = await reserve({
      project,
      workspace: recorded,
      registry: registry.data,
      host: host.data,
      reallocatePorts,
    });

    if (!planned.success) {
      return planned;
    }

    // The refreshed definition must normalize and stay isolated with the planned ports.
    const prepared = await compose.prepare({
      project,
      workspace: recorded,
      reservations: planned.data,
      overlay: false,
    });

    if (!prepared.success) {
      return prepared;
    }

    const isolation = await validateIsolation({
      project,
      workspace: recorded,
      model: prepared.data.model,
      reservations: planned.data,
    });

    if (isolation.length) {
      return fail(...isolation);
    }

    const running = await runningServices(project, recorded);

    if (!running.success) {
      return running;
    }

    const before = registry.data.reservations.filter(
      (reservation) => reservation.workspaceId === workspace.id,
    );

    const ports = portChanges(before, planned.data);
    const changed = recorded.definitionHash !== project.hash;

    const volumes = Object.values(prepared.data.model.volumes)
      .filter((volume) => !volume.external && volume.name)
      .map((volume) => volume.name as string);

    return succeed({
      reservations: planned.data,
      output: {
        applied: false,
        definition: { recorded: recorded.definitionHash, current: project.hash, changed },
        ports,
        endpoints: endpointChanges(project, before, planned.data),
        running: running.data,
        requiresUp: changed || ports.length > 0,
        preserved: {
          volumes,
          worktrees: recorded.resources
            .filter((resource) => resource.kind === 'worktree')
            .map((resource) => resource.id),
        },
      },
    });
  }

  async function apply(
    input: RefreshInput & { workspace: Workspace },
  ): Promise<OperationResult<RefreshOutput>> {
    const { project, workspace } = input;

    // The definition must not change between planning and recording it.
    const reloaded = await loadProject(project.manifestPath);

    if (!reloaded.success) {
      return reloaded;
    }

    const unchanged = verifyInputHash(project.hash, reloaded.data.hash);

    if (!unchanged.success) {
      return unchanged;
    }

    const planned = await plan(input);

    if (!planned.success) {
      return planned;
    }

    const { output, reservations } = planned.data;

    // Moving or releasing a published port needs stopped containers (design 16.3).
    const moves = output.ports.some((change) => change.from !== null);

    if ((input.reallocatePorts || moves) && output.running.length) {
      return fail('workspace_running');
    }

    const target = workspace.composeProject;
    await state.journal(operationId, 'refresh_definition', target, 'intent', [], signal);

    const updated = await state.update(
      operationId,
      (registry) => {
        const current = registry.workspaces[workspace.id];

        if (!current || current.definitionHash !== output.definition.recorded) {
          return fail('definition_changed');
        }

        const taken = registry.reservations.some(
          (reservation) =>
            reservation.workspaceId !== workspace.id &&
            reservations.some(
              (entry) => entry.port === reservation.port && entry.protocol === reservation.protocol,
            ),
        );

        if (taken) {
          return fail('port_conflict');
        }

        Object.assign(registry, {
          reservations: [
            ...registry.reservations.filter(
              (reservation) => reservation.workspaceId !== workspace.id,
            ),
            ...reservations,
          ],
          workspaces: {
            ...registry.workspaces,
            [workspace.id]: {
              ...current,
              definitionHash: project.hash,
              lastOperationId: operationId,
            },
          },
        });

        return succeed(null);
      },
      signal,
    );

    if (!updated.success) {
      await state.journal(
        operationId,
        'refresh_definition',
        target,
        'failed',
        updated.errors,
        signal,
      );

      return updated;
    }

    await state.journal(operationId, 'refresh_definition', target, 'completed', [], signal);

    return succeed({ ...output, applied: true });
  }

  return operation<RefreshInput, RefreshOutput>('Workspaces.Refresh', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;

    if (!input.apply) {
      const planned = await plan({ ...input, workspace });

      return planned.success ? succeed(planned.data.output) : planned;
    }

    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}
