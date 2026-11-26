import { relative, SEPARATOR } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import { composeNamePrefix, hasComposeNameShape, slug } from '@/projects/compose-name.ts';

// `leftover`: this checkout's own, left by a workspace that is gone. `foreign`: not this
// checkout's to list or remove (another project or checkout, or running where it should).
// `unknown`: no container says where it ran, so nothing says whose it is.
export type StackOwner = 'leftover' | 'foreign' | 'unknown';

/**
 * Whose a stack of this project's name shape is. The one rule behind `ace doctor` and
 * `ace workspace prune`; callers leave out the stacks of the checkout's existing workspaces.
 *   - A stack without containers is `unknown`: its volumes and networks carry only Compose's
 *     project label, which names no folder and no checkout.
 *   - A stack with containers is `leftover` only when it ran from a folder under this checkout's
 *     workspaces root whose workspace no longer exists (or has no valid marker), and that folder's
 *     name is the workspace part of the stack's name. The second condition keeps project `shop`
 *     from claiming `ace-shop-admin-gone-<hash>`, which ran from `shop-admin-workspaces/gone`.
 *   - Any other stack with containers is `foreign`.
 */
export function stackOwner({
  project,
  stack,
  workingDirectories,
  workspacesRoot,
  validWorkspaces,
}: {
  project: string;
  stack: string;
  // The Compose working-directory label of each container of the stack.
  workingDirectories: string[];
  workspacesRoot: string;
  validWorkspaces: Set<string>;
}): StackOwner {
  if (!hasComposeNameShape(project, stack)) {
    return 'foreign';
  }

  if (!workingDirectories.length) {
    return 'unknown';
  }

  const workspaceParts = workingDirectories.map((directory) =>
    directory !== workspacesRoot && contains(workspacesRoot, directory)
      ? relative(workspacesRoot, directory).split(SEPARATOR)[0]
      : null,
  );

  const [workspace] = workspaceParts;

  if (!workspace || workspaceParts.some((part) => part !== workspace)) {
    return 'foreign';
  }

  const named = stack.slice(composeNamePrefix(project).length).replace(/-[0-9a-f]{8}$/, '');

  return slug(workspace) === named && !validWorkspaces.has(workspace) ? 'leftover' : 'foreign';
}

const dayMs = 24 * 60 * 60 * 1000;

export const unusedAfterDays = 30;

/**
 * What can honestly be said about how long the objects of an owner-unknown stack have sat unused:
 * Docker gives a volume and a network a creation time and no last-use time, so this is the newest
 * creation time among them, and the stack has no container now. `suggested` is true when that time
 * is `unusedAfterDays` or more before `now`; `date` is null when no object gave a readable time.
 */
export function measuredUnused({
  created,
  now,
}: {
  created: (string | null | undefined)[];
  now: Date;
}): { date: string | null; suggested: boolean } {
  const times = created.flatMap((text) => {
    const time = text ? Date.parse(text) : Number.NaN;

    return Number.isNaN(time) ? [] : [time];
  });

  if (!times.length) {
    return { date: null, suggested: false };
  }

  const newest = Math.max(...times);

  return {
    date: new Date(newest).toISOString(),
    suggested: now.getTime() - newest >= unusedAfterDays * dayMs,
  };
}
