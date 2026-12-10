import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type RemoveNetworksInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  // A network Docker could not be asked to remove counts as not removed.
  bestEffort?: boolean;
  // The first network Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
};

/** Removes networks one by one in the given order.
 * @returns Whether Docker removed each network, in the same order.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove a network.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveNetworks = operation({
  name: 'Docker.RemoveNetworks',
  context: ({ ids }: RemoveNetworksInput) => ({ ids }),
  process,
});

async function process({ docker, ids, bestEffort = false, strict = false }: RemoveNetworksInput) {
  const removed: boolean[] = [];

  for (const id of ids) {
    const argv = ['network', 'rm', id];
    const outcome = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

    if (outcome && !processSucceeded(outcome) && strict) {
      rejectTool('docker', 'docker_remove_failed', outcome);
    }

    removed.push(outcome !== null && processSucceeded(outcome));
  }

  return removed;
}
