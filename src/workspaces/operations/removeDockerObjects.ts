import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { RemoveNetworks } from '@/docker/operations/removeNetworks.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';

type RemoveDockerObjectsInput = {
  docker: Docker;
  containers: string[];
  networks: string[];
  volumes: string[];
  images: string[];
};

/**
 * Workspaces.RemoveDockerObjects: removes the listed objects in dependency order.
 *
 * @returns Nothing.
 * @error `docker_remove_failed`: Docker refused to remove an object.
 * @error `permission_denied`: Docker denied a removal.
 */
export const RemoveDockerObjects = operation({
  name: 'Workspaces.RemoveDockerObjects',
  process,
});

async function process(input: RemoveDockerObjectsInput): Promise<void> {
  const { docker, containers, networks, volumes, images } = input;

  await RemoveContainers.execute({ docker, ids: containers, strict: true });
  await RemoveNetworks.execute({ docker, ids: networks, strict: true });
  await RemoveVolumes.execute({ docker, names: volumes, strict: true });
  await RemoveImages.execute({ docker, ids: images, strict: true });
}
