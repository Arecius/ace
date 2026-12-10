import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchCommitReachableInput = {
  git: Git;
  path: string;
  commit: string;
  commits: string[];
};

/**
 * Git.FetchCommitReachable: whether one of `commits` has `commit` in its history. A commit not
 * present locally (such as a tag on origin that was never fetched) is skipped rather than an error.
 *
 * @returns True when `commit` is reachable from at least one of `commits`.
 * @error `git_failed`: Git could not walk the history; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchCommitReachable = operation({
  name: 'Git.FetchCommitReachable',
  context: ({ path, commit }: FetchCommitReachableInput) => ({ path, commit }),
  process,
});

async function process({
  git,
  path,
  commit,
  commits,
}: FetchCommitReachableInput): Promise<boolean> {
  const counted = await execute(git, path, [
    '-C',
    path,
    'rev-list',
    '--count',
    '--ignore-missing',
    commit,
    '--not',
    ...new Set(commits),
  ]);

  return counted === '0';
}
