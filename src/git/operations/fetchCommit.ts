import { operation } from '@/core/operation.ts';
import { type Git, runGit } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

export type FetchCommitInput = { git: Git; path: string; revision: string };

/**
 * Git.FetchCommit: the full sha a revision names in the checkout at `path`.
 *
 * @returns The sha; null when the revision names no commit.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchCommit = operation({
  name: 'Git.FetchCommit',
  context: ({ path, revision }: FetchCommitInput) => ({ path, revision }),
  process,
});

async function process({ git, path, revision }: FetchCommitInput): Promise<string | null> {
  const checked = await runGit(git, path, [
    '-C',
    path,
    'rev-parse',
    '--verify',
    '--quiet',
    `${revision}^{commit}`,
  ]);

  return processSucceeded(checked) ? checked.stdout.trim() : null;
}
