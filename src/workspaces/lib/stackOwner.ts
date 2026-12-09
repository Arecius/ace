import { relative, SEPARATOR } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import { composeNamePrefix, hasComposeNameShape, slug } from '@/projects/lib/composeName.ts';
import { proxyProject } from '@/stacks/lib/proxyConfig.ts';

// `leftover`: this checkout's own, left by a workspace that is gone. `foreign`: not this
// checkout's to list or remove (another project or checkout, or running where it should).
// `unknown`: no container says where it ran, so nothing says whose it is.
export type StackOwner = 'leftover' | 'foreign' | 'unknown';

type StackOwnerInput = {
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
export function stackOwner(input: StackOwnerInput): StackOwner {
  const { project, stack, workingDirectories, workspacesRoot, heldFolders, others } = input;

  if (stack === proxyProject || !hasComposeNameShape(project, stack) || others?.stacks.has(stack)) {
    return 'foreign';
  }

  if (!workingDirectories.length) {
    return 'unknown';
  }

  const workspaceParts = workingDirectories.map((directory) =>
    workspaceOf(workspacesRoot, directory),
  );

  const [workspace] = workspaceParts;

  if (!workspace || workspaceParts.some((part) => part !== workspace)) {
    return 'foreign';
  }

  const named = stack.slice(composeNamePrefix(project).length).replace(/-[0-9a-f]{8}$/, '');

  const gone = slug(workspace) === named && !heldFolders.has(workspace);
  const ours = !others?.shared || others.recorded.has(workspace);

  return gone && ours ? 'leftover' : 'foreign';
}

/**
 * The newest creation time among an unowned stack's volumes and networks, as an ISO date, or null
 * when no object gave a readable time. Docker gives them a creation time and no last-use time, so
 * this is all that can honestly be said about how long a stack has sat there.
 */
export function newestCreation(created: (string | null | undefined)[]): string | null {
  const times = created.flatMap(readableTime);

  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

// The workspace folder a working directory lies in, under the workspaces root; null elsewhere.
function workspaceOf(workspacesRoot: string, directory: string): string | null {
  return directory !== workspacesRoot && contains(workspacesRoot, directory)
    ? relative(workspacesRoot, directory).split(SEPARATOR)[0]
    : null;
}

// A creation time as milliseconds, or nothing when there is none or it cannot be read.
function readableTime(text: string | null | undefined): number[] {
  const time = text ? Date.parse(text) : Number.NaN;

  return Number.isNaN(time) ? [] : [time];
}
