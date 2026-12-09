import { operation } from '@/core/operation.ts';
import { execute, type Git, slowGitTimeoutMs } from '@/git/lib/client.ts';

export type FetchOriginInput = { git: Git; path: string };

/**
 * Git.FetchOrigin: fetches `origin` and prunes the tracking refs of branches it deleted, so they
 * stop counting as published.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not fetch origin; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchOrigin = operation({
  name: 'Git.FetchOrigin',
  context: ({ path }: FetchOriginInput) => ({ path }),
  process,
});

async function process({ git, path }: FetchOriginInput): Promise<void> {
  await execute(git, path, ['-C', path, 'fetch', '--prune', 'origin'], slowGitTimeoutMs);
}
