import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type TagImageInput = { docker: Pick<Docker, 'command'>; source: string; target: string };

/** Gives a local image another reference.
 * @returns Docker's outcome.
 */
export const TagImage = operation({
  name: 'Docker.TagImage',
  context: ({ source, target }: TagImageInput) => ({ source, target }),
  process,
});

function process({ docker, source, target }: TagImageInput) {
  return docker.command(['image', 'tag', source, target]);
}
