import { InspectNetwork } from '@/docker/operations/inspectNetwork.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { operation, reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { checkNameConflicts, type ExistingResource } from '@/stacks/lib/ownership.ts';
import { type Plan, plan } from '@/stacks/lib/plan.ts';
import { Build, type BuildDependencies, type BuildResult } from '@/stacks/operations/build.ts';
import { AwaitReady, type ServiceReadiness } from '@/stacks/operations/awaitReady.ts';
import { Launch } from '@/stacks/operations/launch.ts';
import { ProxySync } from '@/stacks/operations/proxySync.ts';
import { proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import { inspectedLabels } from '@/stacks/lib/runningServices.ts';
import { plannedResources, selectRoots, variantChanged } from '@/stacks/lib/upPlanning.ts';
import { refuseRunningStack } from '@/stacks/lib/runningStack.ts';
import { ownedContainers } from '@/stacks/queries/ownedContainers.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/docker/lib/composeModel.ts';
import { type ComposeInvocation } from '@/docker/lib/compose.ts';

export { UpCheck } from '@/stacks/operations/upCheck.ts';

export type { ServiceReadiness } from '@/stacks/operations/awaitReady.ts';

export { variantChanged } from '@/stacks/lib/upPlanning.ts';

type UpInput = {
  compose: Compose;
  docker: Docker;
  inspection: DockerInspection;
  // Reuses images built by other copies of the project; without it every up builds.
  sharedBuilds?: BuildDependencies;
  context: DerivedContext;
  services: string[];
  timeoutMs?: number;
  pollIntervalMs?: number;
  // How long to wait before the one retry of a Compose name conflict.
  conflictRetryMs?: number;
  // `--build`: build images even when an identical build exists.
  build?: boolean;
};

export type UpOutput = Omit<Plan, 'repositories'> & {
  services: ServiceReadiness[];
  readinessUnverified: boolean;
  // Each image up needed, reused from an identical build or built now: there when the builds went
  // through the shared builds, also when they had nothing to say.
  buildResults?: BuildResult[];
};

type Preflight = {
  prepared: ComposeInvocation;
  planned: Omit<Plan, 'repositories'>;
};

type ForeignObjectCheck = {
  composeProject: string;
  model: ComposeModel;
  runtime: string[];
};

/**
 * Stacks.Up: builds what the selected services need, starts them detached and waits until they
 * are ready.
 *
 * @returns The roots, the services started with their readiness, the builds and their outcomes.
 * @error `arguments_invalid`: `all` was named together with services.
 * @error `stack_already_running` (`workspace`, `services`): there is nothing to start.
 * @error `foreign_resource_conflict` (`kind`, `name`): an object the stack would create exists
 *   under another Compose project; one per object.
 * @error `compose_failed`: Compose refused to build or start; its exit code goes in the field
 *   `childExitCode`.
 * @error Every refusal after the shared builds carries their outcomes in the field `builds`.
 * @error `stack_start_conflict`: Compose found the stack's names taken twice and no other `up`
 *   brought it up; its exit code goes in the field `childExitCode`.
 * @error `container_missing`: a started service has no container.
 * @error What `Stacks.Build` refuses, when the builds are shared.
 */
export const Up = operation({
  name: 'Stacks.Up',
  validate,
  process,
});

// Everything up checks before it creates or starts anything.
async function validate(input: UpInput): Promise<Preflight> {
  const { compose, docker, inspection, context, services, build } = input;

  if (services.includes('all') && services.length > 1) {
    return reject('arguments_invalid');
  }

  const prepared = await compose.prepare({ context });
  const { model } = prepared;

  const { roots, runtime, builds } = plan(context.manifest, model, selectRoots(context, services));

  // --build rebuilds a running stack too; Compose then recreates what the new images changed.
  // Another variant re-renders it, and Compose recreates what that changed.
  if (!build && !variantChanged(context)) {
    refuseRunningStack(await ownedContainers(inspection, context), { context, model, runtime });
  }

  await refuseForeignObjects(docker, { composeProject: context.composeProject, model, runtime });

  return { prepared, planned: { roots, runtime, builds } };
}

async function process(input: UpInput, preflight: Preflight): Promise<UpOutput> {
  const { roots, runtime, builds } = preflight.planned;
  const buildResults = await buildImages(input, preflight);
  const services = await withBuilds(buildResults, () => startStack(input, preflight));

  return {
    roots,
    runtime,
    builds,
    services,
    readinessUnverified: services.some((entry) => entry.state === 'unverified'),
    ...(buildResults ? { buildResults } : {}),
  };
}

// The outcome of each shared build; undefined when the images were built without sharing or
// there was nothing to build.
async function buildImages(
  input: UpInput,
  preflight: Preflight,
): Promise<BuildResult[] | undefined> {
  const { compose, sharedBuilds, context } = input;
  const { prepared, planned } = preflight;
  const { builds } = planned;

  if (builds.length && sharedBuilds) {
    return Build.execute({
      ...sharedBuilds,
      context,
      model: prepared.model,
      services: builds,
      build: (services) => composeBuild(compose, prepared, services),
      force: input.build ?? false,
    });
  }

  if (builds.length) {
    await composeBuild(compose, prepared, builds);
  }

  return undefined;
}

async function startStack(input: UpInput, preflight: Preflight): Promise<ServiceReadiness[]> {
  const { compose, docker, inspection, context } = input;
  const { timeoutMs = 120000, pollIntervalMs = 500, conflictRetryMs = 1000 } = input;
  const { prepared, planned } = preflight;
  const { roots, runtime } = planned;

  await Launch.execute({ compose, inspection, context, prepared, roots, runtime, conflictRetryMs });

  const ready = await AwaitReady.execute({
    inspection,
    composeProject: context.composeProject,
    model: prepared.model,
    runtime,
    timeoutMs,
    pollIntervalMs,
  });

  if (proxyRoutesOfContext(context).length > 0) {
    const { composeProject, workspaceName: workspace } = context;

    await ProxySync.execute({ docker, inspection, composeProject, workspace });
  }

  return ready;
}

// A planned object that already exists under another Compose project is not this workspace's.
async function refuseForeignObjects(docker: Docker, check: ForeignObjectCheck): Promise<void> {
  const { composeProject, model, runtime } = check;
  const planned = plannedResources(model, composeProject, runtime);
  const existing: ExistingResource[] = [];

  for (const resource of planned) {
    const inspected = await inspectResource(docker, resource);

    if (inspected) {
      existing.push({ ...resource, labels: inspectedLabels(inspected) });
    }
  }

  checkNameConflicts(planned, existing, { 'com.docker.compose.project': composeProject });
}

async function inspectResource(docker: Docker, { kind, name }: { kind: string; name: string }) {
  if (kind === 'container') {
    return (await InspectContainer.execute({ docker, id: name })).inspection;
  }

  const inspect = kind === 'volume' ? InspectVolume : InspectNetwork;

  return inspect.execute({ docker, name });
}

async function composeBuild(
  compose: Compose,
  invocation: ComposeInvocation,
  services: string[],
): Promise<void> {
  const built = await compose.command({ invocation, argv: ['build', ...services], steps: false });

  if (!processSucceeded(built)) {
    rejectTool('docker compose', 'compose_failed', built, { childExitCode: built.exitCode });
  }
}

// What `run` gives; a refusal of it goes on with the outcomes of the shared builds before its own
// fields.
async function withBuilds<T>(builds: BuildResult[] | undefined, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Rejection) || !builds) {
      throw error;
    }

    throw new Rejection(error.errors, {
      fields: { builds, ...error.fields },
      details: error.details,
    });
  }
}
