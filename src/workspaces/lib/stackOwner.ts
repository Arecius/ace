import { relative, SEPARATOR } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';

// `leftover`: this checkout's own, left by a workspace that is gone. `foreign`: not this
// checkout's to list or remove (another project or checkout, or running where it should).
// `unknown`: no container says where it ran, so nothing says whose it is.
export type StackOwner = 'leftover' | 'foreign' | 'unknown';

export type StackOwnerInput = {
  project: string;
  stack: string;
  // The Compose working-directory label of each container of the stack.
  workingDirectories: string[];
  workspacesRoot: string;
  // The folders under the workspaces root that still hold a workspace, of any checkout.
  heldFolders: Set<string>;
  // What `otherCheckouts` found when other checkouts of the project use the workspaces root.
  others?: { stacks: Set<string>; shared: boolean; recorded: Set<string> };
};

/**
 * Whose a stack of this project's name shape is. The one rule behind `ace doctor` and
 * `ace workspace prune`; callers leave out the stacks of the folders that still hold a workspace.
 *   - A stack without containers is `unknown`: its volumes and networks carry only Compose's
 *     project label, which names no folder and no checkout.
 *   - A stack with containers is `leftover` only when it ran from a folder under this checkout's
 *     workspaces root that no longer holds a workspace, and that folder's name is the workspace
 *     part of the stack's name. The second condition keeps project `shop` from claiming
 *     `ace-shop-admin-gone-<hash>`, which ran from `shop-admin-workspaces/gone`.
 *   - Another checkout's stacks are `foreign`, and where checkouts share the workspaces root a
 *     removed workspace is `leftover` only to the one whose Git records it.
 *   - Any other stack with containers is `foreign`.
 */
export async function stackOwner(input: StackOwnerInput): Promise<StackOwner> {
  const { project, stack, workingDirectories, workspacesRoot, heldFolders, others } = input;

  if (others?.stacks.has(stack)) {
    return 'foreign';
  }

  const workspaceParts = workingDirectories.map((directory) =>
    workspaceOf(workspacesRoot, directory),
  );

  const [workspace] = workspaceParts;

  const { workspacePart, matchingWorkspaces } = await FetchComposeNameMatch.execute({
    project,
    stack,
    workspaces: workspace ? [workspace] : [],
  });

  if (workspacePart === null) {
    return 'foreign';
  }

  if (!workingDirectories.length) {
    return 'unknown';
  }

  if (!workspace || workspaceParts.some((part) => part !== workspace)) {
    return 'foreign';
  }

  const gone = matchingWorkspaces.includes(workspace) && !heldFolders.has(workspace);
  const ours = !others?.shared || others.recorded.has(workspace);

  return gone && ours ? 'leftover' : 'foreign';
}

// The workspace folder a working directory lies in, under the workspaces root; null elsewhere.
function workspaceOf(workspacesRoot: string, directory: string): string | null {
  return directory !== workspacesRoot && contains(workspacesRoot, directory)
    ? relative(workspacesRoot, directory).split(SEPARATOR)[0]
    : null;
}
