import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchOriginUrlInput = { git: Git; path: string };

/**
 * Git.FetchOriginUrl: where `origin` points, as the checkout at `path` has it.
 *
 * @returns The configured URL of `origin`.
 * @error `git_failed`: Git could not read the remote URL; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchOriginUrl = operation({
  name: 'Git.FetchOriginUrl',
  context: ({ path }: FetchOriginUrlInput) => ({ path }),
  process,
});

function process({ git, path }: FetchOriginUrlInput): Promise<string> {
  return execute(git, path, ['-C', path, 'remote', 'get-url', 'origin']);
}
