import { ListImageTags } from '@/docker/operations/listImageTags.ts';
import { operation, reject } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { type CachedBuilds, parseCachedBuilds } from '@/stacks/lib/cachedBuilds.ts';

type ListBuildsInput = {
  docker: Docker;
  // The image repository that holds the project's cached builds.
  repository: string;
};

/**
 * Stacks.ListBuilds: every cached build of the project, from the tags of its build repository.
 *
 * @returns Each build's tag and how long it took, by the hash of its inputs.
 * @error `image_list_failed`: Docker could not list the images.
 */
export const ListBuilds = operation({
  name: 'Stacks.ListBuilds',
  context: ({ repository }: ListBuildsInput) => ({ repository }),
  process,
});

async function process({ docker, repository }: ListBuildsInput): Promise<CachedBuilds> {
  const { outcome, tags } = await ListImageTags.execute({ docker, repository });

  if (!processSucceeded(outcome)) {
    return reject('image_list_failed');
  }

  return parseCachedBuilds(tags);
}
