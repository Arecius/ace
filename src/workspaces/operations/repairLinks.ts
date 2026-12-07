import { operation } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { CopiedFile } from '@/projects/definitionFiles.ts';
import { brokenDefinitionLinks } from '@/projects/definitionLinks.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { type WorktreeLink, worktreeLinks } from '@/projects/worktreeWorkspaces.ts';
import { linkIfMissing } from '@/workspaces/lib/folderFiles.ts';

type RepairInput = {
  git: Git;
  // The workspace as selected: its folder and the project of its main checkout.
  context: Pick<ResolveOutput, 'manifest' | 'projectRoot' | 'workspaceRoot'>;
};

type Broken = { worktrees: WorktreeLink[]; definitions: CopiedFile[] };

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

async function validate({ context }: RepairInput): Promise<Broken> {
  return {
    worktrees: (await worktreeLinks(context)).filter(({ broken }) => broken),
    definitions: await brokenDefinitionLinks(context),
  };
}

async function process({ git }: RepairInput, broken: Broken): Promise<{ repaired: string[] }> {
  const { worktrees, definitions } = broken;

  for (const { repository, folder } of worktrees) {
    await git.repairWorktree(repository, folder);
  }

  for (const { source, destination } of definitions) {
    await Deno.remove(destination);
    await linkIfMissing(source, destination);
  }

  return {
    repaired: [
      ...worktrees.map(({ folder }) => folder),
      ...definitions.map(({ destination }) => destination),
    ],
  };
}
