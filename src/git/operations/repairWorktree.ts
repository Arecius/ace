import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type RepairWorktreeInput = { git: Git; repository: string; path: string };

/**
 * Git.RepairWorktree: rewrites Git's two links between a repository and a worktree after either
 * one moved.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not repair them; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const RepairWorktree = operation({
  name: 'Git.RepairWorktree',
  context: ({ repository, path }: RepairWorktreeInput) => ({ repository, path }),
  process,
});

async function process({ git, repository, path }: RepairWorktreeInput): Promise<void> {
  await execute(git, repository, ['-C', repository, 'worktree', 'repair', path]);
}
