import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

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
 */
export const RemoveDockerObjects = operation({
  name: 'Workspaces.RemoveDockerObjects',
  process,
});

async function process(input: RemoveDockerObjectsInput): Promise<void> {
  const { docker, containers, networks, volumes, images } = input;

  const steps: [string[], string[]][] = [
    [['rm', '--force'], containers],
    [['network', 'rm'], networks],
    [['volume', 'rm'], volumes],
    [['image', 'rm'], images],
  ];

  for (const [argv, ids] of steps) {
    for (const id of ids) {
      const removed = await docker.command([...argv, id]);

      if (!processSucceeded(removed)) {
        rejectTool('docker', 'docker_remove_failed', removed);
      }
    }
  }
}
