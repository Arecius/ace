import { operation } from '@/core/operation.ts';
import { type Git, worktreeFolders } from '@/git/lib/client.ts';

export type ListWorktreesInput = { git: Git; repository: string };

/**
 * Git.ListWorktrees: the folders of every worktree registered to a repository, its own checkout
 * included.
 *
 * @returns The folders, in Git's order.
 * @error `git_failed`: Git could not list them; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListWorktrees = operation({
  name: 'Git.ListWorktrees',
  context: ({ repository }: ListWorktreesInput) => ({ repository }),
  process: ({ git, repository }: ListWorktreesInput) => worktreeFolders(git, repository),
});
