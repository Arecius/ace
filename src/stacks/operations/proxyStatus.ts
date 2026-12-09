import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { operation } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/docker/lib/client.ts';
import {
  decodeContainerRoutes,
  proxyContainer,
  proxyImage,
  proxyRouteLabel,
  type ProxyRoute,
} from '@/stacks/lib/proxyConfig.ts';

export type ProxyStatusInput = {
  docker: Docker;
  inspection: DockerInspection;
};

export type ProxyStatusOutput = {
  running: boolean;
  state: string;
  // The stack networks the proxy is connected to.
  networks: string[];
  image: string;
  routes: ProxyRoute[];
};

/**
 * Proxy.Status: reports whether the shared Ace proxy container is running, which stack networks it
 * is connected to, and every active route published by running workspaces.
 *
 * @returns The proxy runtime state and active routes.
 */
export const ProxyStatus = operation({
  name: 'Proxy.Status',
  process,
});

async function process({ docker, inspection }: ProxyStatusInput): Promise<ProxyStatusOutput> {
  const proxy = (await InspectContainer.execute({ docker, id: proxyContainer })).inspection;
  const containers = await ListContainersByLabel.execute({ inspection, label: proxyRouteLabel });
  const routes = decodeContainerRoutes(containers);
  const state = proxy?.State?.Status ?? 'absent';

  return {
    running: state === 'running',
    state,
    networks: Object.keys(proxy?.NetworkSettings?.Networks ?? {})
      .filter((network) => network !== 'bridge')
      .sort(),
    image: proxyImage,
    routes,
  };
}
