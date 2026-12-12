import { operation } from '@/core/operation.ts';
import type { Docker, Inspection } from '@/docker/docker.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { RemoveNetworks } from '@/docker/operations/removeNetworks.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { proxyRouteLabel } from '@/stacks/lib/proxyConfig.ts';
import { decodeShares } from '@/stacks/lib/shareConfig.ts';
import { disconnectProxyFromStack, withProxyLock } from '@/stacks/operations/proxy/sync.ts';
import { sayShareRemoved } from '@/stacks/operations/share/stop.ts';

type RemoveStackResourcesInput = {
  docker: Docker;
  composeProject: string;
  workspace: string;
  containers: Inspection[];
  names: { containers: string[]; networks: string[]; volumes: string[] };
};

/**
 * Stacks.RemoveStackResources: removes the listed objects of a stack. Disconnects the shared
 * proxy under its lock and announces the removal of any share container.
 *
 * @returns Whether the removed stack had proxy routes.
 * @error `proxy_dir_untrusted`: the proxy lock could not be taken in an untrusted directory.
 * @error `docker_remove_failed`: Docker refused to remove an object.
 * @error `permission_denied`: Docker denied a removal.
 */
export const RemoveStackResources = operation({
  name: 'Stacks.RemoveStackResources',
  context: ({ composeProject, workspace }: RemoveStackResourcesInput) => ({
    composeProject,
    workspace,
  }),
  process,
});

async function process(input: RemoveStackResourcesInput): Promise<{ hadProxyRoutes: boolean }> {
  const { docker, containers, composeProject, workspace } = input;

  const hadProxyRoutes = containers.some((container) =>
    Boolean(container.Config?.Labels?.[proxyRouteLabel]),
  );

  if (hadProxyRoutes) {
    // No sync can rejoin the networks between the proxy leaving and their removal.
    await withProxyLock(docker, async () => {
      await disconnectProxyFromStack(docker, composeProject, workspace);
      await removeResources(input);
    });
  } else {
    await removeResources(input);
  }

  return { hadProxyRoutes };
}

async function removeResources({
  docker,
  containers,
  names,
}: RemoveStackResourcesInput): Promise<void> {
  const shares = new Map(decodeShares(containers).map((share) => [share.container, share]));

  for (const [kind, ids] of [
    ['container', names.containers],
    ['network', names.networks],
    ['volume', names.volumes],
  ] as const) {
    for (const id of ids) {
      if (kind === 'container') {
        await RemoveContainers.execute({ docker, ids: [id], strict: true });
      } else if (kind === 'network') {
        await RemoveNetworks.execute({ docker, ids: [id], strict: true });
      } else {
        await RemoveVolumes.execute({ docker, names: [id], strict: true });
      }

      const share = shares.get(id);

      if (share) {
        sayShareRemoved(share);
      }
    }
  }
}
