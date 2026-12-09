import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { removeVolumeArgs } from '@/docker/lib/removeVolumeArgs.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

type RemoveVolumesInput = {
  docker: Pick<Docker, 'command'>;
  names: string[];
  bestEffort?: boolean;
};

/** Removes volumes one by one in the given order.
 * @returns Whether Docker removed each volume, in the same order. Best-effort removal also
 *   records a refusal to run a command as false and continues with the next volume.
 */
export const RemoveVolumes = operation({
  name: 'Docker.RemoveVolumes',
  context: ({ names }: RemoveVolumesInput) => ({ names }),
  process,
});

async function process({ docker, names, bestEffort = false }: RemoveVolumesInput) {
  const removed: boolean[] = [];

  for (const name of names) {
    const argv = removeVolumeArgs(name);
    const outcome = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

    removed.push(outcome !== null && processSucceeded(outcome));
  }

  return removed;
}
