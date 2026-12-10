import { basename, dirname, join, resolve } from '@std/path';
import { exists } from '@/infrastructure/paths.ts';
import { FetchIsLinkedWorktree } from '@/git/operations/fetchIsLinkedWorktree.ts';
import { repositoriesOf } from '@/workspaces/lib/ownCheckout.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';
import { FetchManifest } from '@/projects/operations/fetchManifest.ts';
import { FetchRepositoryPlace } from '@/git/operations/fetchRepositoryPlace.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';

// Whether the folder, in which no workspace was found, is a workspace all the same: a linked
// worktree named as a workspace, in a folder named as the project's workspaces folder or holding
// what Ace's creation of one wrote last. Its link is broken or does not lead to the checkout; only
// that checkout can tell what it is, and where its workspaces folder is. The folder of the workspace
// is the folder of ace.yaml in a worktree of the project's own checkout, the Compose project
// directory for declared repositories.
export async function lostWorkspaceAt(folder: string): Promise<boolean> {
  const manifest = await FetchManifest.execute({ folder });

  if (!manifest) {
    return false;
  }

  const directory = Object.keys(manifest.repositories).length
    ? resolve(folder, manifest.compose.projectDirectory)
    : folder;

  const tree = await worktreeHolding(directory);

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(basename(tree)).success) {
    return false;
  }

  const root = await workspacesRoot(manifest, folder);

  if (
    basename(dirname(tree)) !== basename(root) &&
    !(await exists(join(directory, '.ace', '.gitignore')))
  ) {
    return false;
  }

  for (const { path } of Object.values(repositoriesOf(manifest))) {
    if (await FetchIsLinkedWorktree.execute({ folder: join(tree, path) })) {
      return true;
    }
  }

  return false;
}

// The folder of the workspace a project's folder is in: the top of the linked worktree it lies
// below, else the folder itself.
async function worktreeHolding(directory: string): Promise<string> {
  const place = await FetchRepositoryPlace.execute({ folder: directory });

  return place?.projectPath && (await FetchIsLinkedWorktree.execute({ folder: place.top }))
    ? place.top
    : directory;
}
