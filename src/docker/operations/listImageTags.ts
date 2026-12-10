import { operation } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type ListImageTagsInput = { docker: Pick<Docker, 'command'>; repository: string };

/** Lists local tags for an image repository.
 * @returns Docker's outcome and the tags it listed on success.
 */
export const ListImageTags = operation({
  name: 'Docker.ListImageTags',
  context: ({ repository }: ListImageTagsInput) => ({ repository }),
  validate,

  process(_input, listed) {
    return listed;
  },
});

async function validate({ docker, repository }: ListImageTagsInput) {
  const outcome = await docker.command(['image', 'ls', '--format', '{{.Tag}}', repository]);

  return { outcome, tags: processSucceeded(outcome) ? outputLines(outcome.stdout) : [] };
}
