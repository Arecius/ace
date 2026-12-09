import { operation, reject } from '@/core/operation.ts';
import type { ComposeModel } from '@/docker/lib/composeModel.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { pause } from '@/infrastructure/localSockets.ts';
import { containerOfService, oneShotServices } from '@/stacks/lib/runningServices.ts';

export type ServiceReadiness = {
  service: string;
  containerId: string;
  state: 'ready' | 'unverified' | 'exited';
};

type AwaitReadyInput = {
  inspection: DockerInspection;
  composeProject: string;
  model: ComposeModel;
  // The services to wait for, one after the other, within one deadline.
  runtime: string[];
  timeoutMs: number;
  pollIntervalMs: number;
};

/** Waits until each started service is ready or a one-shot has finished successfully.
 * @returns Each service with its container and its readiness.
 * @error `container_missing`: a service has no container.
 * @error `readiness_timeout`: a service did not reach readiness in time.
 * @error `readiness_unhealthy`: the container's healthcheck reported failure.
 * @error `task_failed`: a required one-shot exited unsuccessfully.
 * @error `operation_cancelled`: readiness waiting was cancelled.
 */
export const AwaitReady = operation({
  name: 'Stacks.AwaitReady',
  validate,

  process(_input, services): ServiceReadiness[] {
    return services;
  },
});

async function validate(request: AwaitReadyInput): Promise<ServiceReadiness[]> {
  const { inspection, composeProject, model, runtime, timeoutMs, pollIntervalMs } = request;
  const deadline = performance.now() + timeoutMs;

  const owned = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: composeProject,
  });

  const oneShots = oneShotServices(model);
  const services: ServiceReadiness[] = [];

  for (const service of runtime) {
    const container = containerOfService(owned, service);

    if (!container?.Id) {
      return reject('container_missing');
    }

    const state = await waitForService({
      inspection,
      containerId: container.Id,
      oneshot: oneShots.has(service),
      timeoutMs: Math.max(0, deadline - performance.now()),
      pollIntervalMs,
    });

    services.push({ service, containerId: container.Id, state });
  }

  return services;
}

type ServiceWait = {
  inspection: DockerInspection;
  containerId: string;
  oneshot: boolean;
  timeoutMs: number;
  pollIntervalMs: number;
};

async function waitForService({
  inspection,
  containerId,
  oneshot,
  timeoutMs,
  pollIntervalMs,
}: ServiceWait): Promise<ServiceReadiness['state']> {
  const { docker, signal } = inspection;
  const deadline = performance.now() + timeoutMs;

  // eslint-disable-next-line no-constant-condition -- bounded by the deadline check below
  while (true) {
    if (signal.aborted) {
      reject('operation_cancelled');
    }

    const inspected = (await InspectContainer.execute({ docker, id: containerId })).inspection;
    const state = inspected && readinessOf(inspected, oneshot);

    if (state) {
      return state;
    }

    const remaining = deadline - performance.now();

    if (remaining <= 0) {
      reject('readiness_timeout');
    }

    const wait = Math.min(pollIntervalMs, remaining);

    await (wait <= 0 ? Promise.resolve() : pause(wait, signal));

    if (performance.now() >= deadline) {
      reject('readiness_timeout');
    }
  }
}

function readinessOf(container: Inspection, oneshot: boolean): ServiceReadiness['state'] | null {
  const state = container.State;
  const health = state?.Health?.Status ?? 'none';

  if (health === 'healthy') {
    return 'ready';
  }

  if (health === 'unhealthy') {
    return reject('readiness_unhealthy');
  }

  if (health !== 'none') {
    return null;
  }

  const running = state?.Status === 'running';

  if (oneshot && !running) {
    return state?.ExitCode === 0 ? 'exited' : reject('task_failed');
  }

  return !oneshot && running ? 'unverified' : null;
}
