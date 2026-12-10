import { operation } from '@/core/operation.ts';
import { execute, type Git, slowGitTimeoutMs } from '@/git/lib/client.ts';

export type AddDetachedWorktreeInput = {
  git: Git;
  repository: string;
  path: string;
  commit: string;
};

/**
 * Git.AddDetachedWorktree: checks out `commit` into a detached worktree at `path`, registered to
 * `repository`. Runs in its own process group so a cancel ends checkout's child process with it.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not add the worktree; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const AddDetachedWorktree = operation({
  name: 'Git.AddDetachedWorktree',
  context: ({ repository, path, commit }: AddDetachedWorktreeInput) => ({
    repository,
    path,
    commit,
  }),
  process,
});

// `worktree add` checks out in a child process, which would outlive it and go on writing the
// folder; its own process group ends them together.
async function process({ git, repository, path, commit }: AddDetachedWorktreeInput): Promise<void> {
  await execute(
    git,
    repository,
    ['-C', repository, 'worktree', 'add', '--detach', path, commit],
    slowGitTimeoutMs,
    true,
  );
}
