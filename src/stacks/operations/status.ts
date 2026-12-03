import { operation } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import type { ResolvedEndpointInfo } from '@/stacks/endpointUrls.ts';
import { decodeShares } from '@/stacks/lib/shareConfig.ts';
import { shareStatuses, type ShareStatus } from '@/stacks/operations/shareStop.ts';
import { noVariant, type StackVariant } from '@/stacks/variants.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

// Without `docker` the shares are not read, which no command line does.
type StatusInput = { inspection: DockerInspection; context: DerivedContext; docker?: Docker };

type RuntimeState =
  | 'absent'
  | 'created'
  | 'running'
  | 'healthy'
  | 'unhealthy'
  | 'exited'
  | 'unknown';

type ServiceStatus = {
  service: string;
  containerId: string | null;
  state: RuntimeState;
  exitCode: number | null;
};

// `variant` is the one the stack's containers carry; `name: null` and no `set` when none.
type StatusOutput = {
  variant: StackVariant;
  services: ServiceStatus[];
  endpoints?: ResolvedEndpointInfo[];
  // The endpoints published on the internet; present only when there are some.
  shares?: ShareStatus[];
};

/**
 * Stacks.Status: the state of every default service and of every service that has a container,
 * and the endpoints shared on the internet with their public URLs.
 *
 * @returns The variant the stack's containers carry, one entry per service and one per share.
 */
export const Status = operation({
  name: 'Stacks.Status',
  process,
});

async function process({ inspection, context, docker }: StatusInput): Promise<StatusOutput> {
  // A container belongs to the workspace when its Compose project label is the derived name.
  const owned = await inspection.listByLabel(
    'container',
    `com.docker.compose.project=${context.composeProject}`,
  );

  const names = [...new Set([...context.manifest.defaults.services, ...observedServices(owned)])];
  const services = names.map((service) => statusOf(service, owned));

  const endpoints = context.endpoints?.some((endpoint) => endpoint.hasDomain)
    ? context.endpoints
    : undefined;

  const shares = docker ? await shareStatuses(docker, decodeShares(owned)) : [];

  return {
    variant: context.runningVariant ?? noVariant,
    services,
    ...(endpoints ? { endpoints } : {}),
    ...(shares.length ? { shares } : {}),
  };
}

function observedServices(containers: Inspection[]): string[] {
  const observed: string[] = [];

  for (const container of containers) {
    const service = serviceOf(container);

    if (service) {
      observed.push(service);
    }
  }

  return observed;
}

function statusOf(service: string, owned: Inspection[]): ServiceStatus {
  const container = owned.find((candidate) => serviceOf(candidate) === service);

  if (!container) {
    return { service, containerId: null, state: 'absent', exitCode: null };
  }

  return {
    service,
    containerId: container.Id ?? null,
    state: runtimeState(container),
    exitCode: container.State?.ExitCode ?? null,
  };
}

function runtimeState(container: Inspection): RuntimeState {
  const health = container.State?.Health?.Status;

  if (health === 'healthy' || health === 'unhealthy') {
    return health;
  }

  const status = container.State?.Status;

  if (status === 'running' || status === 'created' || status === 'exited') {
    return status;
  }

  return status === 'dead' ? 'exited' : 'unknown';
}

function serviceOf(container: Inspection): string | undefined {
  return container.Config?.Labels?.['com.docker.compose.service'];
}
