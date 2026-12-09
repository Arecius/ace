import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { removeVolumeArgs } from '@/docker/lib/removeVolumeArgs.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

type RemoveVolumesInput = {
  docker: Pick<Docker, 'command'>;
  names: string[];
  bestEffort?: boolean;
  // The first volume Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
};

/** Removes volumes one by one in the given order.
 * @returns Whether Docker removed each volume, in the same order. Best-effort removal also
 *   records a refusal to run a command as false and continues with the next volume.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove a volume.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveVolumes = operation({
  name: 'Docker.RemoveVolumes',
  context: ({ names }: RemoveVolumesInput) => ({ names }),
  process,
});

async function process({ docker, names, bestEffort = false, strict = false }: RemoveVolumesInput) {
  const removed: boolean[] = [];

  for (const name of names) {
    const argv = removeVolumeArgs(name);
    const outcome = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

    if (outcome && !processSucceeded(outcome) && strict) {
      rejectTool('docker', 'docker_remove_failed', outcome);
    }

    removed.push(outcome !== null && processSucceeded(outcome));
  }

  return removed;
}
