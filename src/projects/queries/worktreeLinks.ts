import { basename, dirname, join, resolve } from '@std/path';
import { ownWorktree } from '@/infrastructure/worktreeLinks.ts';
import { checkoutAnchor } from '@/projects/lib/ownCheckout.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import type { Manifest } from '@/projects/schemas.ts';

type Place = { manifest: Manifest; projectRoot: string; workspaceRoot: string };

export type WorktreeLink = { repository: string; folder: string; broken: boolean };

// The repositories of the project that have their worktree in the workspace folder, the folder of
// the workspaces folder (the worktree's top for a project below the top of its repository). Read
// from Git: nothing Ace wrote is needed.
export async function worktreeLinks(place: Place): Promise<WorktreeLink[]> {
  const { projectRoot, workspaceRoot } = place;
  const { manifest, projectPath } = await checkoutOf(place.manifest, projectRoot);
  const anchor = checkoutAnchor(manifest, projectRoot, projectPath);
  const links: WorktreeLink[] = [];

  for (const { path } of Object.values(manifest.repositories)) {
    const repository = resolve(anchor, path);
    const folder = join(workspaceRoot, path);
    const name = join(basename(dirname(workspaceRoot)), basename(workspaceRoot), path);
    const found = await ownWorktree({ repository, folder, place: name });

    if (found) {
      links.push({ repository, folder, broken: found.broken });
    }
  }

  return links;
}
