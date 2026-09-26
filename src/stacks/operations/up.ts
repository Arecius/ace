import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import type { Compose, ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection, Inspection, Readiness } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import {
  checkNameConflicts,
  type ExistingResource,
  generateOwnershipLabels,
  owns,
  type PlannedResource,
  verifyInputHash,
} from '@/stacks/ownership.ts';
import { type ComposeModel, plan, type Plan } from '@/stacks/plan.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type UpInput = {
  project: Project;
  workspace: Workspace | null;
  services: string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
};

export type ServiceReadiness = {
  service: string;
  containerId: string;
  state: Readiness['state'];
};

export type UpOutput = Omit<Plan, 'repositories'> & {
  services: ServiceReadiness[];
  readinessUnverified: boolean;
};

type Journal = (step: string, target: string, outcome: string, errors?: string[]) => Promise<void>;

function validate({ workspace, services }: UpInput): string[] {
  const errors: string[] = [];

  if (!workspace) {
    errors.push('workspace_not_found');
  }

  if (services.includes('all') && services.length > 1) {
    errors.push('arguments_invalid');
  }

  return errors;
}

function selectRoots(workspace: Workspace, services: string[]): string[] {
  if (!services.length || services[0] === 'all') {
    return workspace.selectedServices;
  }

  return services;
}

// Journal error fields accept bare identifiers; drop the ':kind:name' detail suffix.
function journalErrors(errors: string[]): string[] {
  return errors.map((error) => error.split(':')[0]);
}

// A service another service waits on with service_completed_successfully is a one-shot.
function oneShotServices(model: ComposeModel): Set<string> {
  const oneShots = new Set<string>();

  for (const service of Object.values(model.services)) {
    const dependencies = service.depends_on;

    if (dependencies && !Array.isArray(dependencies)) {
      for (const [name, edge] of Object.entries(dependencies)) {
        const condition = (edge as { condition?: unknown } | null)?.condition;

        if (condition === 'service_completed_successfully') {
          oneShots.add(name);
        }
      }
    }
  }

  return oneShots;
}

function plannedResources(
  model: ComposeModel,
  composeProject: string,
  runtime: string[],
): PlannedResource[] {
  const containers = runtime.map((service) => ({
    kind: 'container',
    name: `${composeProject}-${service}-1`,
  }));

  const owned = (kind: 'volume' | 'network', entries: ComposeModel['volumes']) =>
    Object.entries(entries)
      .filter(([, resource]) => !resource.external)
      .map(([key, resource]) => ({ kind, name: resource.name ?? `${composeProject}_${key}` }));

  return [...containers, ...owned('volume', model.volumes), ...owned('network', model.networks)];
}

function inspectedLabels(inspection: Inspection): Record<string, string> | undefined {
  return inspection.Config?.Labels ?? inspection.Labels ?? undefined;
}

export function createUp({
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

  const journal: Journal = (step, target, outcome, errors = []) =>
    state.journal(operationId, step, target, outcome, journalErrors(errors));

  async function verifyDefinition(project: Project): Promise<OperationResult<void>> {
    const reloaded = await loadProject(project.manifestPath);

    const verified = reloaded.success
      ? verifyInputHash(project.hash, reloaded.data.hash)
      : reloaded;

    await journal(
      'verify_definition',
      project.manifestPath,
      verified.success ? 'completed' : 'failed',
      verified.errors,
    );

    return verified;
  }

  // Compose would silently recreate a deleted named volume; refuse instead.
  async function verifyRecordedVolumes(workspace: Workspace): Promise<OperationResult<void>> {
    const recorded = workspace.resources.filter(
      (resource) =>
        resource.kind === 'volume' && resource.persistent && resource.state === 'present',
    );

    for (const volume of recorded) {
      const inspected = await docker.inspect('volume', volume.id);

      if (!inspected.success) {
        return inspected;
      }

      if (!inspected.data) {
        return fail('volume_missing');
      }
    }

    return succeed(undefined);
  }

  async function refuseForeignObjects({
    project,
    workspace,
    model,
    runtime,
  }: {
    project: Project;
    workspace: Workspace;
    model: ComposeModel;
    runtime: string[];
  }): Promise<OperationResult<void>> {
    const planned = plannedResources(model, workspace.composeProject, runtime);
    const existing: ExistingResource[] = [];

    for (const resource of planned) {
      const inspected = await docker.inspect(
        resource.kind as 'container' | 'volume' | 'network',
        resource.name,
      );

      if (!inspected.success) {
        return inspected;
      }

      if (inspected.data) {
        existing.push({ ...resource, labels: inspectedLabels(inspected.data) });
      }
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    return checkNameConflicts(planned, existing, ownership);
  }

  async function runCompose(
    invocation: ComposeInvocation,
    step: string,
    argv: string[],
    target: string,
  ): Promise<OperationResult<void>> {
    await journal(step, target, 'intent');
    const result = await compose.command({ invocation, argv });

    if (!result.success) {
      await journal(step, target, 'failed', result.errors);

      return result;
    }

    if (!processSucceeded(result.data)) {
      report.childExitCode = result.data.exitCode;
      await journal(step, target, 'failed', ['compose_failed']);

      return failWithDetails('compose_failed', result.data);
    }

    await journal(step, target, 'completed');

    return succeed(undefined);
  }

  async function awaitReadiness({
    project,
    workspace,
    model,
    runtime,
    timeoutMs,
    pollIntervalMs,
  }: {
    project: Project;
    workspace: Workspace;
    model: ComposeModel;
    runtime: string[];
    timeoutMs: number;
    pollIntervalMs: number;
  }): Promise<OperationResult<ServiceReadiness[]>> {
    const deadline = performance.now() + timeoutMs;
    const listed = await inspection.listByLabel('container', `dev.ace.workspace=${workspace.id}`);

    if (!listed.success) {
      return listed;
    }

    const ownership = generateOwnershipLabels(
      workspace.installationId,
      workspace.id,
      project.manifest.project.id,
    );

    const owned = listed.data.filter((container) =>
      owns(inspectedLabels(container) ?? {}, ownership),
    );

    const oneShots = oneShotServices(model);
    const services: ServiceReadiness[] = [];

    for (const service of runtime) {
      const container = owned.find(
        (candidate) => inspectedLabels(candidate)?.['com.docker.compose.service'] === service,
      );

      if (!container?.Id) {
        await journal('readiness', service, 'failed', ['container_missing']);

        return fail('container_missing');
      }

      const ready = await inspection.waitForReady({
        containerId: container.Id,
        expectation: oneShots.has(service) ? 'oneshot' : 'daemon',
        timeoutMs: Math.max(0, deadline - performance.now()),
        pollIntervalMs,
      });

      if (!ready.success) {
        await journal('readiness', service, 'failed', ready.errors);

        return ready;
      }

      await journal('readiness', service, ready.data.state);
      services.push({ service, containerId: container.Id, state: ready.data.state });
    }

    return succeed(services);
  }

  async function apply({
    project,
    workspace: selected,
    services,
    timeoutMs = 120000,
    pollIntervalMs = 500,
  }: UpInput & { workspace: Workspace }): Promise<OperationResult<UpOutput>> {
    const verified = await verifyDefinition(project);

    if (!verified.success) {
      return verified;
    }

    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const workspace = registry.data.workspaces[selected.id];

    if (!workspace) {
      return fail('workspace_not_found');
    }

    const volumes = await verifyRecordedVolumes(workspace);

    if (!volumes.success) {
      return volumes;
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

    const { model } = prepared.data;
    const planned = plan(project.manifest, model, selectRoots(workspace, services));

    if (!planned.success) {
      return planned;
    }

    const { roots, runtime, builds } = planned.data;
    const foreign = await refuseForeignObjects({ project, workspace, model, runtime });

    if (!foreign.success) {
      return foreign;
    }

    if (builds.length) {
      const built = await runCompose(
        prepared.data,
        'build',
        ['build', ...builds],
        builds.join(','),
      );

      if (!built.success) {
        return built;
      }
    }

    const started = await runCompose(
      prepared.data,
      'start',
      ['up', '-d', ...roots],
      roots.join(','),
    );

    if (!started.success) {
      return started;
    }

    const readiness = await awaitReadiness({
      project,
      workspace,
      model,
      runtime,
      timeoutMs,
      pollIntervalMs,
    });

    if (!readiness.success) {
      return readiness;
    }

    const readinessUnverified = readiness.data.some((entry) => entry.state === 'unverified');
    report.readinessUnverified = readinessUnverified;

    return succeed({ roots, runtime, builds, services: readiness.data, readinessUnverified });
  }

  return operation<UpInput, UpOutput>('Stacks.Up', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const workspace = input.workspace as Workspace;
    const lockKey = await workspaceCreationLockKey(workspace.installationId, workspace.name);

    return state.lock(lockKey, operationId, () => apply({ ...input, workspace }), signal);
  });
}
