import { operation, reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection, Inspection, Readiness } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import {
  checkNameConflicts,
  type ExistingResource,
  type PlannedResource,
} from '@/stacks/ownership.ts';
import { type Plan, plan } from '@/stacks/plan.ts';
import { Build, type BuildDependencies, type BuildResult } from '@/stacks/operations/build.ts';
import { sameVariant } from '@/stacks/variants.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
import { type ComposeInvocation } from '@/infrastructure/compose.ts';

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

export type ServiceReadiness = {
  service: string;
  containerId: string;
  state: Readiness['state'];
};

export type UpOutput = Omit<Plan, 'repositories'> & {
  services: ServiceReadiness[];
  readinessUnverified: boolean;
  // Each image up needed, reused from an identical build or built now: there when the builds went
  // through the shared builds, also when they had nothing to say.
  buildResults?: BuildResult[];
};

type UpCheckInput = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  services: string[];
};

type UpCheckOutput = { childExitCode?: number | null };

type Preflight = {
  prepared: ComposeInvocation;
  planned: Omit<Plan, 'repositories'>;
};

// No command line services (or `all`) means the manifest's default services.
function selectRoots({ manifest }: DerivedContext, services: string[]): string[] {
  if (!services.length || services[0] === 'all') {
    return manifest.defaults.services;
  }

  return services;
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

// The containers of the workspace's Compose project; null when Docker could not be asked.
async function listOwned(
  inspection: DockerInspection,
  { composeProject }: DerivedContext,
): Promise<Inspection[] | null> {
  try {
    return await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// A Compose command whose refusal the caller lives with; null when Compose could not be run (the
// call raised a rejection).
async function tryCompose(
  compose: Compose,
  parameters: Parameters<Compose['command']>[0],
): Promise<Awaited<ReturnType<Compose['command']>> | null> {
  try {
    return await compose.command(parameters);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

// What Docker and Compose say when an object they are asked to create is already there.
const nameConflict = /already exists|already in use|Conflict\. The (container )?name/i;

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

// A running stack asked for a variant other than the one its containers carry.
export function variantChanged({ variant, runningVariant }: DerivedContext): boolean {
  return runningVariant !== null && !sameVariant(variant, runningVariant);
}

function inspectedLabels(inspection: Inspection): Record<string, string> | undefined {
  return inspection.Config?.Labels ?? inspection.Labels ?? undefined;
}

// Rejects with `stack_already_running` (`workspace`, `services`) when every service `up` would
// start already has what `up` would give it: a running container, or, for a one-shot service, a
// container that finished successfully. Reads Docker's state; nothing is written.
async function refuseRunningStack({
  context,
  inspection,
  model,
  runtime,
}: {
  context: DerivedContext;
  inspection: DockerInspection;
  model: ComposeModel;
  runtime: string[];
}): Promise<void> {
  const owned = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${context.composeProject}`,
  );

  const oneShots = oneShotServices(model);

  const settled = runtime.filter((service) =>
    owned.some((container) => {
      const status = container.State?.Status;

      return (
        inspectedLabels(container)?.['com.docker.compose.service'] === service &&
        (status === 'running' ||
          (oneShots.has(service) && status === 'exited' && container.State?.ExitCode === 0))
      );
    }),
  );

  if (settled.length === runtime.length) {
    reject({
      id: 'stack_already_running',
      workspace: context.workspaceName,
      services: runtime.join(','),
    });
  }
}

// Runs a check and passes on only the refusal that says the stack runs. Any other refusal means
// the question could not be answered, and is left for what comes next to report: its fields are
// what this gives.
async function refuseOnlyRunning(check: () => Promise<void>): Promise<Record<string, unknown>> {
  try {
    await check();

    return {};
  } catch (error) {
    if (!(error instanceof Rejection) || error.errors[0].id === 'stack_already_running') {
      throw error;
    }

    return error.fields;
  }
}

/**
 * Stacks.UpCheck: whether `ace up` would find nothing to do, asked before it sets anything up.
 * Anything that keeps the question from being answered (a Compose file that needs a missing env
 * file, Docker not answering) is left for `ace up` itself to report.
 *
 * @returns The exit code of a Compose that refused to render the stack, as `childExitCode`, when
 *   that kept the question from being answered; nothing otherwise.
 * @error `stack_already_running` (`workspace`, `services`): every service `up` would start is
 *   already running, or finished successfully when it is a one-shot.
 */
export const UpCheck = operation({
  name: 'Stacks.UpCheck',
  validate: validateCheck,
  process: (_input: UpCheckInput, unanswered) => unanswered,
});

async function validateCheck({
  compose,
  inspection,
  context,
  services,
}: UpCheckInput): Promise<UpCheckOutput> {
  // Nothing of this workspace exists yet: there is nothing to find running, and Compose must
  // not read the project's files before `ace up` has set them up.
  const owned = await listOwned(inspection, context);

  if (!owned || owned.length === 0) {
    return {};
  }

  const fields = await refuseOnlyRunning(async () => {
    const { model } = await compose.prepare({ context });
    const { runtime } = plan(context.manifest, model, selectRoots(context, services));

    await refuseRunningStack({ context, inspection, model, runtime });
  });

  return 'childExitCode' in fields ? { childExitCode: fields.childExitCode as number | null } : {};
}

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
 */
export const Up = operation({
  name: 'Stacks.Up',
  validate,

  async process(input: UpInput, { prepared, planned }): Promise<UpOutput> {
    const {
      compose,
      inspection,
      sharedBuilds,
      context,
      timeoutMs = 120000,
      pollIntervalMs = 500,
      conflictRetryMs = 1000,
    } = input;

    const { roots, runtime, builds } = planned;

    let buildResults: BuildResult[] | undefined;

    if (builds.length && sharedBuilds) {
      buildResults = await Build.execute({
        ...sharedBuilds,
        context,
        model: prepared.model,
        services: builds,
        build: (services) => runCompose(compose, prepared, ['build', ...services]),
        force: input.build ?? false,
      });
    } else if (builds.length) {
      await runCompose(compose, prepared, ['build', ...builds]);
    }

    const services = await withBuilds(buildResults, async () => {
      await runCompose(compose, prepared, ['up', '-d', ...roots], {
        retryAfterMs: conflictRetryMs,
        findRunning: () =>
          refuseRunningStack({ context, inspection, model: prepared.model, runtime }),
      });

      return awaitReadiness(inspection, {
        composeProject: context.composeProject,
        model: prepared.model,
        runtime,
        timeoutMs,
        pollIntervalMs,
      });
    });

    return {
      roots,
      runtime,
      builds,
      services,
      readinessUnverified: services.some((entry) => entry.state === 'unverified'),
      ...(buildResults ? { buildResults } : {}),
    };
  },
});

// Everything up checks before it creates or starts anything.
async function validate({
  compose,
  docker,
  inspection,
  context,
  services,
  build,
}: UpInput): Promise<Preflight> {
  if (services.includes('all') && services.length > 1) {
    return reject('arguments_invalid');
  }

  const prepared = await compose.prepare({ context });
  const { model } = prepared;

  const { roots, runtime, builds } = plan(context.manifest, model, selectRoots(context, services));

  // --build rebuilds a running stack too; Compose then recreates what the new images changed.
  // Another variant re-renders it, and Compose recreates what that changed.
  if (!build && !variantChanged(context)) {
    await refuseRunningStack({ context, inspection, model, runtime });
  }

  await refuseForeignObjects(docker, {
    composeProject: context.composeProject,
    model,
    runtime,
  });

  return { prepared, planned: { roots, runtime, builds } };
}

// A planned object that already exists under another Compose project is not this workspace's.
async function refuseForeignObjects(
  docker: Docker,
  {
    composeProject,
    model,
    runtime,
  }: {
    composeProject: string;
    model: ComposeModel;
    runtime: string[];
  },
): Promise<void> {
  const planned = plannedResources(model, composeProject, runtime);
  const existing: ExistingResource[] = [];

  for (const resource of planned) {
    const inspected = await docker.inspect(
      resource.kind as 'container' | 'volume' | 'network',
      resource.name,
    );

    if (inspected) {
      existing.push({ ...resource, labels: inspectedLabels(inspected) });
    }
  }

  checkNameConflicts(planned, existing, { 'com.docker.compose.project': composeProject });
}

async function runCompose(
  compose: Compose,
  invocation: ComposeInvocation,
  argv: string[],
  { retryAfterMs, findRunning }: { retryAfterMs?: number; findRunning?: () => Promise<void> } = {},
): Promise<void> {
  const result = await compose.command({ invocation, argv, steps: argv[0] === 'up' });

  if (processSucceeded(result)) {
    return;
  }

  // Another `ace up` of the same workspace can create the same objects at the same moment.
  // Without a lock the loser sees a name conflict; it looks at the containers again, and if
  // the other command has not won either, tries once more.
  if (retryAfterMs !== undefined && findRunning && nameConflict.test(result.stderr)) {
    await refuseOnlyRunning(findRunning);

    await new Promise((resolve) => {
      setTimeout(resolve, retryAfterMs);
    });

    const again = await tryCompose(compose, { invocation, argv, steps: argv[0] === 'up' });

    if (again && processSucceeded(again)) {
      return;
    }

    if (again && nameConflict.test(again.stderr)) {
      await refuseOnlyRunning(findRunning);

      rejectTool('docker compose', 'stack_start_conflict', again, {
        childExitCode: again.exitCode,
      });
    }
  }

  rejectTool('docker compose', 'compose_failed', result, {
    childExitCode: result.exitCode,
  });
}

async function awaitReadiness(
  inspection: DockerInspection,
  {
    composeProject,
    model,
    runtime,
    timeoutMs,
    pollIntervalMs,
  }: {
    composeProject: string;
    model: ComposeModel;
    runtime: string[];
    timeoutMs: number;
    pollIntervalMs: number;
  },
): Promise<ServiceReadiness[]> {
  const deadline = performance.now() + timeoutMs;

  const owned = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${composeProject}`,
  );

  const oneShots = oneShotServices(model);
  const services: ServiceReadiness[] = [];

  for (const service of runtime) {
    const container = owned.find(
      (candidate) => inspectedLabels(candidate)?.['com.docker.compose.service'] === service,
    );

    if (!container?.Id) {
      return reject('container_missing');
    }

    const ready = await inspection.waitForReady({
      containerId: container.Id,
      expectation: oneShots.has(service) ? 'oneshot' : 'daemon',
      timeoutMs: Math.max(0, deadline - performance.now()),
      pollIntervalMs,
    });

    services.push({ service, containerId: container.Id, state: ready.state });
  }

  return services;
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
