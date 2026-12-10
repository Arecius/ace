import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchContainerImagesInput = { docker: Pick<Docker, 'command'>; ids: string[] };

/** Reads the image ID of each container in a batch.
 * @returns Docker's outcome and the reported image IDs on success.
 */
export const FetchContainerImages = operation({
  name: 'Docker.FetchContainerImages',
  context: ({ ids }: FetchContainerImagesInput) => ({ ids }),
  validate,

  process(_input, inspected) {
    return inspected;
  },
});

async function validate({ docker, ids }: FetchContainerImagesInput) {
  const outcome = await docker.command(['container', 'inspect', '--format', '{{.Image}}', ...ids]);

  return { outcome, images: processSucceeded(outcome) ? outputLines(outcome.stdout) : [] };
}
