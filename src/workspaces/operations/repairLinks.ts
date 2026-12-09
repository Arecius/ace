import { recordChange } from '@/core/changes.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { operation } from '@/core/operation.ts';
import { linkIfMissing } from '@/infrastructure/fileCopies.ts';
import type { Git } from '@/git/git.ts';
import { RepairWorktree } from '@/git/operations/repairWorktree.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import type { BrokenLinks } from '@/workspaces/lib/hasBrokenLinks.ts';
import { brokenLinks } from '@/workspaces/queries/brokenLinks.ts';

type RepairInput = {
  git: Git;
  // The workspace as selected: its folder and the project of its main checkout.
  context: Pick<ResolveOutput, 'manifest' | 'projectRoot' | 'workspaceRoot'>;
  notice?: NoticeSink;
};

/**
 * Workspaces.RepairLinks: mends what a move or a rename of the main checkout broke in a workspace:
 * has Git rewrite the links between the repositories and their worktrees, and points the links to
 * the definition files at the project's again.
 *
 * @returns The worktrees and definition files repaired.
 * @error Git's own refusals (`git_failed`, `process_unavailable`) pass through.
 */
export const RepairLinks = operation({
  name: 'Workspaces.RepairLinks',
  validate,
  process,
});

function validate({ context }: RepairInput): Promise<BrokenLinks> {
  return brokenLinks(context);
}

async function process(input: RepairInput, broken: BrokenLinks): Promise<{ repaired: string[] }> {
  const { git, notice = () => {} } = input;
  const { worktrees, definitions } = broken;

  for (const { repository, folder } of worktrees) {
    await RepairWorktree.execute({ git, repository, path: folder });
  }

  for (const { source, destination } of definitions) {
    await Deno.remove(destination);
    await linkIfMissing(source, destination);
  }

  const repaired = [
    ...worktrees.map(({ folder }) => folder),
    ...definitions.map(({ destination }) => destination),
  ];

  // It can be a command on one workspace that changed files and Git's links of it.
  if (repaired.length) {
    notice({ id: 'workspace_links_repaired', paths: repaired });
  }

  for (const path of repaired) {
    recordChange('linksRepaired', { path });
  }

  return { repaired };
}
