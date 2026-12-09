import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchCurrentBranchInput = { git: Git; path: string };

/**
 * Git.FetchCurrentBranch: the branch a checkout is on.
 *
 * @returns Its name; empty when HEAD is detached.
 * @error `git_failed`: Git could not read the checkout; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchCurrentBranch = operation({
  name: 'Git.FetchCurrentBranch',
  context: ({ path }: FetchCurrentBranchInput) => ({ path }),
  process: ({ git, path }: FetchCurrentBranchInput) =>
    execute(git, path, ['-C', path, 'branch', '--show-current']),
});
