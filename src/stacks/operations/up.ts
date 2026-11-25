import { operation, reject, Rejection, rejectTool, unwrap } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { Docker, DockerInspection, Inspection, Readiness } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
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

// Rejects with `stack_already_running:<workspace>:<services>` when every service `up` would start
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
}): Promise<void> {
  const owned = unwrap(
    await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${context.composeProject}`,
    ),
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
    reject(`stack_already_running:${context.workspaceName}:${runtime.join(',')}`);
  }
}

const stackAlreadyRunning = /^stack_already_running:/;

// Runs a check and passes on only the refusal that says the stack runs. Any other refusal means
// the question could not be answered, and is left for what comes next to report.
async function refuseOnlyRunning(check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (!(error instanceof Rejection) || stackAlreadyRunning.test(error.errors[0])) {
      throw error;
    }
  }
}

/**
 * Stacks.UpCheck: whether `ace up` would find nothing to do, asked before it sets anything up.
 * Anything that keeps the question from being answered (a Compose file that needs a missing env
 * file, Docker not answering) is left for `ace up` itself to report.
 *
 * @returns Nothing.
 * @error `stack_already_running:<workspace>:<services>`: every service `up` would start is
 *   already running, or finished successfully when it is a one-shot.
 */
export function createUpCheck({
  compose,
  inspection,
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  trace: Trace;
}) {
  return operation({
    name: 'Stacks.UpCheck',
    trace,
    validate,
    process: () => {},
  });

  async function validate({ context, services }: { context: DerivedContext; services: string[] }) {
    // Nothing of this workspace exists yet: there is nothing to find running, and Compose must
    // not read the project's files before `ace up` has set them up.
    const owned = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${context.composeProject}`,
    );

    if (!owned.success || owned.data.length === 0) {
      return;
    }

    await refuseOnlyRunning(async () => {
      const { model } = await compose.prepare({ context });
      const { runtime } = plan(context.manifest, model, selectRoots(context, services));

      await refuseRunningStack({ context, inspection, model, runtime });
    });
  }
}

/**
 * Stacks.Up: builds what the selected services need, starts them detached, waits until they are
 * ready and runs the startup tasks in order.
 *
 * @returns The roots, the services started with their readiness, the builds and their outcomes.
 * @error `arguments_invalid`: `all` was named together with services.
 * @error `stack_already_running:<workspace>:<services>`: there is nothing to start.
 * @error `foreign_resource_conflict:<kind>:<name>`: an object the stack would create exists
 *   under another Compose project; one per object.
 * @error `compose_failed`: Compose refused to build or start; its exit code goes in the field
 *   `childExitCode`.
 * @error `stack_start_conflict`: Compose found the stack's names taken twice and no other `up`
 *   brought it up; its exit code goes in the field `childExitCode`.
 * @error `container_missing`: a started service has no container.
 *
 * A startup task's own rejection passes through with the task in the field `startupFailed`.
 */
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

  return operation({
    name: 'Stacks.Up',
    trace,
    validate,

    async process(input: UpInput, { prepared, planned }): Promise<UpOutput> {
      const { context, timeoutMs = 120000, pollIntervalMs = 500, conflictRetryMs = 1000 } = input;
      const { roots, runtime, builds } = planned;

      let buildResults: BuildResult[] = [];

      if (builds.length && sharedBuilds) {
        buildResults = await sharedBuilds.prepare({
          context,
          model: prepared.model,
          services: builds,
          build: (services) => runCompose(prepared, ['build', ...services]),
          force: input.build ?? false,
        });

        report.builds = buildResults;
      } else if (builds.length) {
        await runCompose(prepared, ['build', ...builds]);
      }

      await runCompose(prepared, ['up', '-d', ...roots], {
        retryAfterMs: conflictRetryMs,
        findRunning: () =>
          refuseRunningStack({ context, inspection, model: prepared.model, runtime }),
      });

      const services = await awaitReadiness({
        composeProject: context.composeProject,
        model: prepared.model,
        runtime,
        timeoutMs,
        pollIntervalMs,
      });

      const readinessUnverified = services.some((entry) => entry.state === 'unverified');
      report.readinessUnverified = readinessUnverified;

      // Startup tasks run in order on every up, once the stack is up; the first failure stops the
      // rest and is the error of `up`.
      const completed: string[] = [];
      report.startupTasks = completed;

      for (const task of context.manifest.startup.tasks) {
        let refusal: Rejection | null = null;

        try {
          await Run.execute({ context, task, forwarded: [] });
        } catch (error) {
          if (!(error instanceof Rejection)) {
            throw error;
          }

          refusal = error;
        }

        // The task's own report fields are about that task, not about this `up`.
        delete report.completed;
        delete report.halted;

        if (refusal) {
          throw new Rejection(refusal.errors, {
            fields: { ...refusal.fields, startupFailed: task },
            details: refusal.details,
          });
        }

        completed.push(task);
      }

      return {
        roots,
        runtime,
        builds,
        services,
        readinessUnverified,
        ...(buildResults.length ? { buildResults } : {}),
      };
    },
  });

  // Everything up checks before it creates or starts anything.
  async function validate({ context, services, build }: UpInput): Promise<Preflight> {
    if (services.includes('all') && services.length > 1) {
      return reject('arguments_invalid');
    }

    const prepared = await compose.prepare({ context });
    const { model } = prepared;

    const { roots, runtime, builds } = plan(
      context.manifest,
      model,
      selectRoots(context, services),
    );

    // --build rebuilds a running stack too; Compose then recreates what the new images changed.
    // Another variant re-renders it, and Compose recreates what that changed.
    if (!build && !variantChanged(context)) {
      await refuseRunningStack({ context, inspection, model, runtime });
    }

    await refuseForeignObjects({ composeProject: context.composeProject, model, runtime });

    return { prepared, planned: { roots, runtime, builds } };
  }

  // A planned object that already exists under another Compose project is not this workspace's.
  async function refuseForeignObjects({
    composeProject,
    model,
    runtime,
  }: {
    composeProject: string;
    model: ComposeModel;
    runtime: string[];
  }): Promise<void> {
    const planned = plannedResources(model, composeProject, runtime);
    const existing: ExistingResource[] = [];

    for (const resource of planned) {
      const inspected = unwrap(
        await docker.inspect(resource.kind as 'container' | 'volume' | 'network', resource.name),
      );

      if (inspected) {
        existing.push({ ...resource, labels: inspectedLabels(inspected) });
      }
    }

    checkNameConflicts(planned, existing, { 'com.docker.compose.project': composeProject });
  }

  async function runCompose(
    invocation: ComposeInvocation,
    argv: string[],
    {
      retryAfterMs,
      findRunning,
    }: { retryAfterMs?: number; findRunning?: () => Promise<void> } = {},
  ): Promise<void> {
    const result = unwrap(await compose.command({ invocation, argv, steps: argv[0] === 'up' }));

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

      const again = await compose.command({ invocation, argv, steps: argv[0] === 'up' });

      if (again.success && processSucceeded(again.data)) {
        return;
      }

      if (again.success && nameConflict.test(again.data.stderr)) {
        await refuseOnlyRunning(findRunning);

        rejectTool('docker compose', 'stack_start_conflict', again.data, {
          childExitCode: again.data.exitCode,
        });
      }
    }

    rejectTool('docker compose', 'compose_failed', result, {
      childExitCode: result.exitCode,
    });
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
  }): Promise<ServiceReadiness[]> {
    const deadline = performance.now() + timeoutMs;

    const owned = unwrap(
      await inspection.listByLabel('container', `com.docker.compose.project=${composeProject}`),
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

      const ready = unwrap(
        await inspection.waitForReady({
          containerId: container.Id,
          expectation: oneShots.has(service) ? 'oneshot' : 'daemon',
          timeoutMs: Math.max(0, deadline - performance.now()),
          pollIntervalMs,
        }),
      );

      services.push({ service, containerId: container.Id, state: ready.state });
    }

    return services;
  }
}
