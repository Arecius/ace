import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection, Inspection, Readiness } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import {
  checkNameConflicts,
  type ExistingResource,
  type PlannedResource,
} from '@/stacks/ownership.ts';
import { type Plan, plan } from '@/stacks/plan.ts';
import { type BuildResult, type SharedBuilds } from '@/stacks/shared-builds.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { sameVariant } from '@/stacks/variants.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
import { type ComposeInvocation } from '@/infrastructure/compose.ts';

type UpInput = {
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
  // Each image up needed: reused from an identical build or built now.
  buildResults?: BuildResult[];
};

type Preflight = {
  prepared: ComposeInvocation;
  planned: Omit<Plan, 'repositories'>;
};

function validate({ services }: UpInput): string[] {
  return services.includes('all') && services.length > 1 ? ['arguments_invalid'] : [];
}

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

// Fails with `stack_already_running:<workspace>:<services>` when every service `up` would start
// already has what `up` would give it: a running container, or, for a one-shot service, a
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
}): Promise<OperationResult<void>> {
  const owned = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${context.composeProject}`,
  );

  if (!owned.success) {
    return owned;
  }

  const oneShots = oneShotServices(model);

  const settled = runtime.filter((service) =>
    owned.data.some((container) => {
      const status = container.State?.Status;

      return (
        inspectedLabels(container)?.['com.docker.compose.service'] === service &&
        (status === 'running' ||
          (oneShots.has(service) && status === 'exited' && container.State?.ExitCode === 0))
      );
    }),
  );

  return settled.length === runtime.length
    ? fail(`stack_already_running:${context.workspaceName}:${runtime.join(',')}`)
    : succeed(undefined);
}

const stackAlreadyRunning = /^stack_already_running:/;

// Whether `ace up` would find nothing to do, asked before it sets anything up. Anything that
// keeps the question from being answered (a Compose file that needs a missing env file, Docker
// not answering) is left for `ace up` itself to report.
export function createUpCheck({
  compose,
  inspection,
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  trace: Trace;
}) {
  return operation<{ context: DerivedContext; services: string[] }, void>(
    'Stacks.UpCheck',
    trace,
    async ({ context, services }) => {
      // Nothing of this workspace exists yet: there is nothing to find running, and Compose must
      // not read the project's files before `ace up` has set them up.
      const owned = await inspection.listByLabel(
        'container',
        `com.docker.compose.project=${context.composeProject}`,
      );

      if (!owned.success || owned.data.length === 0) {
        return succeed(undefined);
      }

      const prepared = await compose.prepare({ context });

      if (!prepared.success) {
        return succeed(undefined);
      }

      const planned = plan(context.manifest, prepared.data.model, selectRoots(context, services));

      if (!planned.success) {
        return succeed(undefined);
      }

      const running = await refuseRunningStack({
        context,
        inspection,
        model: prepared.data.model,
        runtime: planned.data.runtime,
      });

      return !running.success && stackAlreadyRunning.test(running.errors[0])
        ? running
        : succeed(undefined);
    },
  );
}

export function createUp({
  compose,
  docker,
  inspection,
  cleanupDocker = docker,
  sharedBuilds,
  cancel,
  trace,
}: {
  compose: Compose;
  docker: Docker;
  inspection: DockerInspection;
  // Removes startup task containers; built on a signal the caller never aborts.
  cleanupDocker?: Docker;
  // Reuses images built by other copies of the project; without it every up builds.
  sharedBuilds?: SharedBuilds;
  cancel?: () => void;
  trace: Trace;
}) {
  const { report } = trace;

  const Run = createRun({
    compose,
    inspection,
    cleanupDocker,
    builds: sharedBuilds,
    cancel,
    trace,
  });

  // A planned object that already exists under another Compose project is not this workspace's.
  async function refuseForeignObjects({
    composeProject,
    model,
    runtime,
  }: {
    composeProject: string;
    model: ComposeModel;
    runtime: string[];
  }): Promise<OperationResult<void>> {
    const planned = plannedResources(model, composeProject, runtime);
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

    return checkNameConflicts(planned, existing, {
      'com.docker.compose.project': composeProject,
    });
  }

  async function runCompose(
    invocation: ComposeInvocation,
    argv: string[],
    {
      retryAfterMs,
      findRunning,
    }: { retryAfterMs?: number; findRunning?: () => Promise<OperationResult<void>> } = {},
  ): Promise<OperationResult<void>> {
    const result = await compose.command({ invocation, argv, steps: argv[0] === 'up' });

    if (!result.success) {
      return result;
    }

    if (processSucceeded(result.data)) {
      return succeed(undefined);
    }

    // Another `ace up` of the same workspace can create the same objects at the same moment.
    // Without a lock the loser sees a name conflict; it looks at the containers again, and if
    // the other command has not won either, tries once more.
    if (retryAfterMs !== undefined && findRunning && nameConflict.test(result.data.stderr)) {
      const won = await findRunning();

      if (!won.success && stackAlreadyRunning.test(won.errors[0])) {
        return won;
      }

      await new Promise((resolve) => {
        setTimeout(resolve, retryAfterMs);
      });

      const again = await compose.command({ invocation, argv, steps: argv[0] === 'up' });

      if (again.success && processSucceeded(again.data)) {
        return succeed(undefined);
      }

      if (again.success && nameConflict.test(again.data.stderr)) {
        const wonLater = await findRunning();

        if (!wonLater.success && stackAlreadyRunning.test(wonLater.errors[0])) {
          return wonLater;
        }

        report.childExitCode = again.data.exitCode;

        return toolFailure('docker compose', 'stack_start_conflict', again.data);
      }
    }

    report.childExitCode = result.data.exitCode;

    return toolFailure('docker compose', 'compose_failed', result.data);
  }

  async function awaitReadiness({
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
  }): Promise<OperationResult<ServiceReadiness[]>> {
    const deadline = performance.now() + timeoutMs;

    const owned = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    if (!owned.success) {
      return owned;
    }

    const oneShots = oneShotServices(model);
    const services: ServiceReadiness[] = [];

    for (const service of runtime) {
      const container = owned.data.find(
        (candidate) => inspectedLabels(candidate)?.['com.docker.compose.service'] === service,
      );

      if (!container?.Id) {
        return fail('container_missing');
      }

      const ready = await inspection.waitForReady({
        containerId: container.Id,
        expectation: oneShots.has(service) ? 'oneshot' : 'daemon',
        timeoutMs: Math.max(0, deadline - performance.now()),
        pollIntervalMs,
      });

      if (!ready.success) {
        return ready;
      }

      services.push({ service, containerId: container.Id, state: ready.data.state });
    }

    return succeed(services);
  }

  // Everything up checks before it creates or starts anything.
  async function preflight({
    context,
    services,
    build,
  }: UpInput): Promise<OperationResult<Preflight>> {
    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const { model } = prepared.data;
    const planned = plan(context.manifest, model, selectRoots(context, services));

    if (!planned.success) {
      return planned;
    }

    const { roots, runtime, builds } = planned.data;

    // --build rebuilds a running stack too; Compose then recreates what the new images changed.
    // Another variant re-renders it, and Compose recreates what that changed.
    const running =
      build || variantChanged(context)
        ? succeed(undefined)
        : await refuseRunningStack({ context, inspection, model, runtime });

    if (!running.success) {
      return running;
    }

    const foreign = await refuseForeignObjects({
      composeProject: context.composeProject,
      model,
      runtime,
    });

    if (!foreign.success) {
      return foreign;
    }

    return succeed({ prepared: prepared.data, planned: { roots, runtime, builds } });
  }

  return operation<UpInput, UpOutput>('Stacks.Up', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { context, timeoutMs = 120000, pollIntervalMs = 500, conflictRetryMs = 1000 } = input;

    const checked = await preflight(input);

    if (!checked.success) {
      return checked;
    }

    const { prepared, planned } = checked.data;
    const { roots, runtime, builds } = planned;

    let buildResults: BuildResult[] = [];

    if (builds.length && sharedBuilds) {
      const sharedBuild = await sharedBuilds.prepare({
        context,
        model: prepared.model,
        services: builds,
        build: (services) => runCompose(prepared, ['build', ...services]),
        force: input.build ?? false,
      });

      if (!sharedBuild.success) {
        return sharedBuild;
      }

      buildResults = sharedBuild.data;
      report.builds = buildResults;
    } else if (builds.length) {
      const built = await runCompose(prepared, ['build', ...builds]);

      if (!built.success) {
        return built;
      }
    }

    const started = await runCompose(prepared, ['up', '-d', ...roots], {
      retryAfterMs: conflictRetryMs,
      findRunning: () =>
        refuseRunningStack({ context, inspection, model: prepared.model, runtime }),
    });

    if (!started.success) {
      return started;
    }

    const readiness = await awaitReadiness({
      composeProject: context.composeProject,
      model: prepared.model,
      runtime,
      timeoutMs,
      pollIntervalMs,
    });

    if (!readiness.success) {
      return readiness;
    }

    const readinessUnverified = readiness.data.some((entry) => entry.state === 'unverified');
    report.readinessUnverified = readinessUnverified;

    // Startup tasks run in order on every up, once the stack is up; the first failure stops the
    // rest and is the error of `up`.
    const startup = context.manifest.startup.tasks;
    const completed: string[] = [];
    report.startupTasks = completed;

    for (const task of startup) {
      const ran = await Run.execute({ context, task, forwarded: [] });

      // The task's own report fields are about that task, not about this `up`.
      delete report.completed;
      delete report.halted;

      if (!ran.success) {
        report.startupFailed = task;

        return ran;
      }

      completed.push(task);
    }

    return succeed({
      roots,
      runtime,
      builds,
      services: readiness.data,
      readinessUnverified,
      ...(buildResults.length ? { buildResults } : {}),
    });
  });
}
