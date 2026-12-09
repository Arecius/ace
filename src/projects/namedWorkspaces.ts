import { basename, join } from '@std/path';
import { reject, Rejection } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import { canonical } from '@/infrastructure/paths.ts';
import {
  boundaryFailure,
  readWorkspaceMarker,
  type WorkspaceMarker,
  WorkspaceMarkerSchema,
  workspacesRoot,
} from '@/projects/marker.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { worktreeLinks } from '@/projects/worktreeWorkspaces.ts';

// The workspaces of a project: the folders of its workspaces folder, named by themselves, that Git
// links to its repositories, and the folder workspaces whose marker names it.
export async function listNamedWorkspaces({
  manifest,
  projectRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
}): Promise<string[]> {
  const root = await workspacesRoot(manifest, projectRoot);

  const names: string[] = [];

  try {
    const primaryRoot = await canonical(projectRoot);

    for (const entry of await entriesOf(root)) {
      const folder = join(root, entry.name);
      const place = { manifest, projectRoot: primaryRoot, workspaceRoot: folder };

      if (entry.isDirectory && (await isWorkspace(place))) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    return reject(boundaryFailure(error));
  }

  return names.sort();
}

// The folders under the workspaces root that still hold a workspace: a worktree's `.git` or a
// marker, readable or not, whichever checkout made it. Their stacks are in use or may be.
export async function listHeldFolders({
  manifest,
  projectRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
}): Promise<string[]> {
  const root = await workspacesRoot(manifest, projectRoot);
  const names: string[] = [];

  try {
    for (const { name } of await entriesOf(root)) {
      const folder = join(root, name);

      const held = [
        join(folder, '.ace', 'workspace.json'),
        join(folder, '.git'),
        ...Object.values(manifest.repositories).map(({ path }) => join(folder, path, '.git')),
      ];

      if (await anyMayExist(held)) {
        names.push(name);
      }
    }
  } catch (error) {
    return reject(boundaryFailure(error));
  }

  return names.sort();
}

// The folder of a named workspace's project in the workspaces folder: below the worktree's top for
// a project below the top of its repository, the workspace's own folder otherwise and for a folder
// workspace, which has no worktree.
export async function workspaceFolder(
  root: string,
  name: string,
  projectPath: string,
): Promise<string> {
  const folder = join(root, name);
  const worktree = projectPath && (await Deno.lstat(join(folder, '.git')).catch(() => null));

  return worktree ? join(folder, projectPath) : folder;
}

async function isWorkspace(place: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<boolean> {
  const { manifest, projectRoot, workspaceRoot } = place;
  const name = basename(workspaceRoot);

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(name).success) {
    return false;
  }

  if ((await worktreeLinks(place)).length) {
    return true;
  }

  return isMarkedWorkspace({ project: manifest.project.id, projectRoot, workspaceRoot });
}

// Whether a folder is a folder workspace of a checkout (`projectRoot`, canonical): a marker that
// belongs to another project or checkout, or claims another name, makes none.
export async function isMarkedWorkspace(place: {
  project: string;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<boolean> {
  const { project, projectRoot, workspaceRoot } = place;
  const marker = await usableMarker(workspaceRoot);

  return (
    marker?.project === project &&
    marker.workspace === basename(workspaceRoot) &&
    (await canonical(marker.primaryRoot)) === projectRoot
  );
}

async function anyMayExist(paths: string[]): Promise<boolean> {
  for (const path of paths) {
    if (await mayExist(path)) {
      return true;
    }
  }

  return false;
}

// Whether something is there, or cannot be told: only a missing path is a no.
async function mayExist(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory) {
      return false;
    }

    if (isSystemError(error)) {
      return true;
    }

    throw error;
  }
}

// The entries of a folder; none when the folder is not there, the only missing thing that is no
// refusal.
async function entriesOf(folder: string): Promise<Deno.DirEntry[]> {
  const entries: Deno.DirEntry[] = [];

  try {
    for await (const entry of Deno.readDir(folder)) {
      entries.push(entry);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  return entries;
}

// The marker of a folder, or `null` when it has none or the one it has cannot be used.
async function usableMarker(folder: string): Promise<WorkspaceMarker | null> {
  try {
    return await readWorkspaceMarker(folder);
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}
