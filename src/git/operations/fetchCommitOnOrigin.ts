import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchCommitOnOriginInput = { git: Git; path: string; commit: string };

/**
 * Git.FetchCommitOnOrigin: whether a branch of `origin` contains `commit`, as of the last fetch.
 *
 * @returns True when at least one `refs/remotes/origin/` ref contains `commit`.
 * @error `git_failed`: Git could not inspect the refs; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchCommitOnOrigin = operation({
  name: 'Git.FetchCommitOnOrigin',
  context: ({ path, commit }: FetchCommitOnOriginInput) => ({ path, commit }),
  process,
});

async function process({ git, path, commit }: FetchCommitOnOriginInput): Promise<boolean> {
  const listed = await execute(git, path, [
    '-C',
    path,
    'for-each-ref',
    '--count=1',
    `--contains=${commit}`,
    'refs/remotes/origin/',
  ]);

  return listed !== '';
}
