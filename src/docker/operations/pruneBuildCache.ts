import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';

type PruneBuildCacheInput = {
  docker: Pick<Docker, 'command'>;
  unusedForHours: number;
  bestEffort?: boolean;
  deadline?: number;
};

/** Removes build cache entries older than the given age.
 * @returns Docker's outcome, or null when a best-effort command could not run.
 */
export const PruneBuildCache = operation({
  name: 'Docker.PruneBuildCache',
  context: ({ unusedForHours }: PruneBuildCacheInput) => ({ unusedForHours }),
  process,
});

function process({ docker, unusedForHours, bestEffort, deadline }: PruneBuildCacheInput) {
  const argv = ['builder', 'prune', '--filter', `until=${unusedForHours}h`, '-f'];

  return bestEffort ? tryCommand(docker, argv, deadline) : docker.command(argv, deadline);
}
