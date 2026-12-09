import type { CopiedFile } from '@/projects/definitionFiles.ts';
import { brokenDefinitionLinks } from '@/projects/definitionLinks.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { type WorktreeLink, worktreeLinks } from '@/projects/worktreeWorkspaces.ts';

export type BrokenLinks = { worktrees: WorktreeLink[]; definitions: CopiedFile[] };

// What a move or a rename of the main checkout broke in a workspace: the links between the
// repositories and their worktrees, and the links to the definition files.
export async function brokenLinks(
  place: Pick<ResolveOutput, 'manifest' | 'projectRoot' | 'workspaceRoot'>,
): Promise<BrokenLinks> {
  return {
    worktrees: (await worktreeLinks(place)).filter(({ broken }) => broken),
    definitions: await brokenDefinitionLinks(place),
  };
}

export function hasBrokenLinks({ worktrees, definitions }: BrokenLinks): boolean {
  return worktrees.length > 0 || definitions.length > 0;
}
