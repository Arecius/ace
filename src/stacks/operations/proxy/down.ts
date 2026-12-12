import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { join } from '@std/path';
import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { withFileMutex } from '@/infrastructure/localSockets.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';
import { proxyContainer, proxyDataVolume } from '@/stacks/lib/proxyConfig.ts';
import { proxyRuntimeDir } from '@/stacks/lib/proxyDir.ts';
import { EnsureProxyDir } from '@/stacks/operations/ensureProxyDir.ts';

export type ProxyDownInput = {
  docker: Docker;
  volumes?: boolean;
  proxyDir?: string;
};

export type ProxyDownOutput = {
  stopped: boolean;
  removedVolume: boolean;
};

/**
 * Proxy.Down: stops and removes the shared Ace proxy container, which leaves the stacks' networks
 * with it, and with `volumes` also deletes the local CA data volume.
 *
 * @returns What was stopped or removed.
 * @error `proxy_dir_untrusted`: the folder for the proxy's files is a symlink, belongs to another
 *   user or is not a folder.
 * @error `proxy_stop_failed`: Docker could not remove the proxy container or data volume.
 */
export const ProxyDown = operation({
  name: 'Proxy.Down',
  process,
});

async function process(input: ProxyDownInput): Promise<ProxyDownOutput> {
  const dir = await EnsureProxyDir.execute({ dir: input.proxyDir ?? proxyRuntimeDir() });

  return withFileMutex(join(dir, 'proxy.lock'), () => takeDown(input, dir));
}

async function takeDown(input: ProxyDownInput, dir: string): Promise<ProxyDownOutput> {
  const { docker, volumes = false } = input;
  const proxy = (await InspectContainer.execute({ docker, id: proxyContainer })).inspection;
  let stopped = false;

  if (proxy) {
    const removed = (
      await RemoveContainers.execute({ docker, ids: [proxyContainer], output: 'outcome' })
    ).outcome;

    if (!processSucceeded(removed)) {
      rejectTool('docker', 'proxy_stop_failed', removed);
    }

    stopped = true;
  }

  await Deno.remove(join(dir, 'caddy', 'Caddyfile')).catch(missingAsNull);

  const removedVolume = volumes ? await removeDataVolume(docker) : false;

  return { stopped, removedVolume };
}

async function removeDataVolume(docker: Docker): Promise<boolean> {
  const volume = await InspectVolume.execute({ docker, name: proxyDataVolume });

  if (!volume) {
    return false;
  }

  await RemoveVolumes.execute({
    docker,
    names: [proxyDataVolume],
    onRefusal: (outcome) => rejectTool('docker', 'proxy_stop_failed', outcome),
  });

  return true;
}
