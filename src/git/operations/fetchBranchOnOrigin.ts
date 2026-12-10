import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchBranchOnOriginInput = { git: Git; path: string; branch: string };

/**
 * Git.FetchBranchOnOrigin: whether `origin` has `branch` as of the last fetch. The symbolic
 * `origin/HEAD` only points at one, and a name that merely starts with this one is another branch.
 *
 * @returns True when `refs/remotes/origin/<branch>` is a non-symbolic ref.
 * @error `git_failed`: Git could not list the ref; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchBranchOnOrigin = operation({
  name: 'Git.FetchBranchOnOrigin',
  context: ({ path, branch }: FetchBranchOnOriginInput) => ({ path, branch }),
  process,
});

async function process({ git, path, branch }: FetchBranchOnOriginInput): Promise<boolean> {
  const name = `refs/remotes/origin/${branch}`;

  const listed = await execute(git, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname) %(symref)',
    name,
  ]);

  return listed.split('\n').some((line) => line.trim() === name);
}
