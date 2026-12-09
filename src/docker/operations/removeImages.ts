import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

type RemoveImagesInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  // A image Docker could not be asked to remove counts as not removed.
  bestEffort?: boolean;
  // The first image Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
};

/** Removes images one by one in the given order.
 * @returns Whether Docker removed each image, in the same order.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove a image.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveImages = operation({
  name: 'Docker.RemoveImages',
  context: ({ ids }: RemoveImagesInput) => ({ ids }),
  process,
});

async function process({ docker, ids, bestEffort = false, strict = false }: RemoveImagesInput) {
  const removed: boolean[] = [];

  for (const id of ids) {
    const argv = ['image', 'rm', id];
    const outcome = bestEffort ? await tryCommand(docker, argv) : await docker.command(argv);

    if (outcome && !processSucceeded(outcome) && strict) {
      rejectTool('docker', 'docker_remove_failed', outcome);
    }

    removed.push(outcome !== null && processSucceeded(outcome));
  }

  return removed;
}
