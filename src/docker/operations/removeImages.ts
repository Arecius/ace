import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { removeImageArgs } from '@/docker/lib/removeImageArgs.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type RemoveImagesInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  // An image Docker could not be asked to remove counts as not removed.
  bestEffort?: boolean;
  // The first image Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
  deadline?: number;
  force?: boolean;
  // With outcome output Docker receives all the IDs together.
  output?: 'outcome';
};

type RemoveImagesOperation = {
  execute(
    input: RemoveImagesInput & { output: 'outcome'; bestEffort?: false },
  ): Promise<ProcessOutcome>;
  execute(input: RemoveImagesInput & { output: 'outcome' }): Promise<ProcessOutcome | null>;
  execute(input: RemoveImagesInput & { output?: undefined }): Promise<boolean[]>;
};

/** Removes the given image references.
 * @returns Whether Docker removed each image, in order. With outcome output, Docker receives all the
 *   IDs together and the result preserves Docker's output or a best-effort refusal.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove an image.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveImages = operation({
  name: 'Docker.RemoveImages',
  context: ({ ids }: RemoveImagesInput) => ({ ids }),
  process,
}) as RemoveImagesOperation;

async function process(input: RemoveImagesInput): Promise<boolean[] | ProcessOutcome | null> {
  const { ids, strict, output } = input;

  if (output === 'outcome') {
    return remove(input, ids);
  }

  const removed: boolean[] = [];

  for (const id of ids) {
    const outcome = await remove(input, [id]);

    if (outcome && !processSucceeded(outcome) && strict) {
      rejectTool('docker', 'docker_remove_failed', outcome);
    }

    removed.push(outcome !== null && processSucceeded(outcome));
  }

  return removed;
}

function remove({ docker, deadline, bestEffort, force }: RemoveImagesInput, ids: string[]) {
  const argv = removeImageArgs(ids, force);

  return bestEffort ? tryCommand(docker, argv, deadline) : docker.command(argv, deadline);
}
