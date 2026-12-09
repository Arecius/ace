import { join } from '@std/path';
import { leadsNowhere, reachable } from '@/infrastructure/paths.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import { upFrom } from '@/projects/lib/ownCheckout.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { type WorktreeLink, worktreeLinks } from '@/projects/queries/worktreeLinks.ts';
import { type CopiedFile, definitionCopies } from '@/workspaces/lib/definitionCopies.ts';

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

// The links to definition files that lead nowhere while the project has the file, as after the
// project folder was renamed.
async function brokenDefinitionLinks(input: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<CopiedFile[]> {
  const { manifest, projectRoot, workspaceRoot } = input;
  const { projectPath } = await checkoutOf(manifest, projectRoot);
  const tree = upFrom(workspaceRoot, projectPath);
  const worktrees: string[] = [];

  for (const { path } of Object.values(manifest.repositories)) {
    if (await reachable(join(tree, path, '.git'))) {
      worktrees.push(join(tree, path));
    }
  }

  const broken: CopiedFile[] = [];

  for (const copy of definitionCopies({ ...input, worktrees })) {
    if (copy.link && (await leadsNowhere(copy.destination)) && (await reachable(copy.source))) {
      broken.push(copy);
    }
  }

  return broken;
}
