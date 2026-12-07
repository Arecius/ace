import { operation } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { type WorktreeLink, worktreeLinks } from '@/projects/worktreeWorkspaces.ts';

type RepairInput = {
  git: Git;
  // The workspace as selected: its folder and the project of its main checkout.
  context: Pick<ResolveOutput, 'manifest' | 'projectRoot' | 'workspaceRoot'>;
};

/**
 * Workspaces.RepairLinks: has Git rewrite the links between the main checkout's repositories and
 * the worktrees of a workspace that a move or a rename broke. Only Git's own links change.
 *
 * @returns The worktrees repaired.
 * @error Git's own refusals (`git_failed`, `process_unavailable`) pass through.
 */
export const RepairLinks = operation({
  name: 'Workspaces.RepairLinks',
  validate,
  process,
});

async function validate({ context }: RepairInput): Promise<WorktreeLink[]> {
  return (await worktreeLinks(context)).filter(({ broken }) => broken);
}

async function process(
  { git }: RepairInput,
  broken: WorktreeLink[],
): Promise<{ repaired: string[] }> {
  for (const { repository, folder } of broken) {
    await git.repairWorktree(repository, folder);
  }

  return { repaired: broken.map(({ folder }) => folder) };
}
