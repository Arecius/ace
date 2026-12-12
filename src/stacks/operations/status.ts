import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { operation } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/docker/docker.ts';
import type { ResolvedEndpointInfo } from '@/projects/lib/endpointUrls.ts';
import { proxyContainer } from '@/stacks/lib/proxyConfig.ts';
import { decodeShares } from '@/stacks/lib/shareConfig.ts';
import { FetchEndpointUrl } from '@/projects/operations/fetchEndpointUrl.ts';
import { shareStatuses, type ShareStatus } from '@/stacks/operations/share/stop.ts';
import { noVariant, type StackVariant } from '@/stacks/lib/variants.ts';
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

// `domain` is the endpoint's `.localhost` domain while the shared proxy routes it, else null.
type StatusEndpoint = ResolvedEndpointInfo & { domain: string | null };

// `variant` is the one the stack's containers carry; `name: null` and no `set` when none.
type StatusOutput = {
  variant: StackVariant;
  services: ServiceStatus[];
  // The endpoints whose service is running; present only when there are some.
  endpoints?: StatusEndpoint[];
  // The endpoints published on the internet; present only when there are some.
  shares?: ShareStatus[];
};

/**
 * Stacks.Status: the state of every default service and of every service that has a container, the
 * URL of each endpoint whose service is running, and the endpoints shared on the internet with
 * their public URLs. Reads only.
 *
 * @returns The variant the stack's containers carry, one entry per service, one per running
 *   endpoint and one per share.
 */
export const Status = operation({
  name: 'Stacks.Status',
  process,
});

async function process({ inspection, context, docker }: StatusInput): Promise<StatusOutput> {
  // A container belongs to the workspace when its Compose project label is the derived name.
  const owned = await ListContainersByLabel.execute({
    inspection,
    label: 'com.docker.compose.project',
    value: context.composeProject,
  });

  const names = [...new Set([...context.manifest.defaults.services, ...observedServices(owned)])];
  const services = names.map((service) => statusOf(service, owned));

  const endpoints = await runningEndpoints(context, owned, docker);

  const shares = docker ? await shareStatuses(docker, decodeShares(owned)) : [];

  return {
    variant: context.runningVariant ?? noVariant,
    services,
    ...(endpoints.length ? { endpoints } : {}),
    ...(shares.length ? { shares } : {}),
  };
}

async function runningEndpoints(
  context: DerivedContext,
  owned: Inspection[],
  docker: Docker | undefined,
): Promise<StatusEndpoint[]> {
  // A task's container of a service serves nothing.
  const running = new Set(
    owned
      .filter((container) => container.State?.Status === 'running' && !isTask(container))
      .map(serviceOf),
  );

  const served = (context.endpoints ?? []).filter(({ service }) => running.has(service));
  const routed = served.some(({ proxy }) => proxy) && (await proxyRoutes(context, docker));

  const endpoints: StatusEndpoint[] = [];

  for (const endpoint of served) {
    const url = await FetchEndpointUrl.execute({
      environment: context.environment,
      endpoint: endpoint.key,
    });

    endpoints.push({
      ...endpoint,
      url: url ?? endpoint.url,
      domain: endpoint.proxy && routed ? endpoint.host : null,
    });
  }

  return endpoints;
}

// Whether the shared proxy runs and is on a network of this stack.
async function proxyRoutes(context: DerivedContext, docker: Docker | undefined): Promise<boolean> {
  const proxy = await docker?.inspect('container', proxyContainer);

  return (
    proxy?.State?.Status === 'running' &&
    Object.keys(proxy.NetworkSettings?.Networks ?? {}).some((network) =>
      network.startsWith(`${context.composeProject}_`),
    )
  );
}

function isTask(container: Inspection): boolean {
  return container.Config?.Labels?.['com.docker.compose.oneoff'] === 'True';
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
