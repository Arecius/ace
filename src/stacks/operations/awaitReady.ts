import { operation, reject } from '@/core/operation.ts';
import type { ComposeModel } from '@/infrastructure/composeModel.ts';
import type { DockerInspection, Readiness } from '@/infrastructure/docker.ts';
import { containerOfService, oneShotServices } from '@/stacks/lib/runningServices.ts';

export type ServiceReadiness = {
  service: string;
  containerId: string;
  state: Readiness['state'];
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

/**
 * Stacks.AwaitReady: waits until each started service is ready: a daemon running and healthy, a
 * one-shot finished. A service that is not ready by the deadline is reported as such, not refused.
 *
 * @returns Each service with its container and its readiness.
 * @error `container_missing`: a service has no container.
 */
export const AwaitReady = operation({
  name: 'Stacks.AwaitReady',

  async process({
    inspection,
    composeProject,
    model,
    runtime,
    timeoutMs,
    pollIntervalMs,
  }: AwaitReadyInput): Promise<ServiceReadiness[]> {
    const deadline = performance.now() + timeoutMs;

    const owned = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    const oneShots = oneShotServices(model);
    const services: ServiceReadiness[] = [];

    for (const service of runtime) {
      const container = containerOfService(owned, service);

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
  },
});
