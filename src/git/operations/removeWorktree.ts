import { operation } from '@/core/operation.ts';
import {
  type Git,
  type RemovalOptions,
  removeRegistered,
  requireRemovable,
} from '@/git/lib/client.ts';

export type RemoveWorktreeInput = { git: Git; repository: string; path: string } & RemovalOptions;

/**
 * Git.RemoveWorktree: removes a worktree of a repository, its folder and Git's record of it; the
 * branch stays. Git refuses a worktree with modified or untracked files unless `force` is set, and
 * a locked one unless `locked` is set too.
 *
 * @returns Nothing.
 * @error `repository_path_invalid`: the repository or the worktree is not an absolute path.
 * @error `permission_denied`: something is mounted inside the worktree; the mounts go in the
 *   details.
 * @error `git_failed`: Git refused the removal; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const RemoveWorktree = operation({
  name: 'Git.RemoveWorktree',
  context: ({ repository, path }: RemoveWorktreeInput) => ({ repository, path }),
  validate,
  process,
});

function validate({ repository, path }: RemoveWorktreeInput): Promise<void> {
  return requireRemovable(repository, path);
}

async function process(input: RemoveWorktreeInput): Promise<void> {
  const { git, repository, path, force, locked } = input;

  await removeRegistered(git, repository, path, { force, locked });
}
