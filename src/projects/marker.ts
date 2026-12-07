import { isAbsolute, join, resolve } from '@std/path';
import { z } from 'zod';
import { canonical } from '@/infrastructure/paths.ts';
import { reject, Rejection } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The marker of a named workspace: it names the project and workspace itself, so nothing else is
// needed to interpret it.
export const WorkspaceMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  project: z.string().min(1),
  workspace: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,39}$/)
    .refine((value) => value !== 'default'),
  primaryRoot: z.string().refine((value) => isAbsolute(value) && !value.includes('\0')),
});

export type WorkspaceMarker = z.infer<typeof WorkspaceMarkerSchema>;

function boundaryFailure(error: unknown): string {
  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  if (isSystemError(error)) {
    return 'workspace_marker_invalid';
  }

  throw error;
}

// `null` when the folder has no marker file; a rejection when the file exists but cannot be used.
export async function readWorkspaceMarker(folder: string): Promise<WorkspaceMarker | null> {
  let contents: string;

  try {
    contents = await Deno.readTextFile(join(folder, '.ace', 'workspace.json'));
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? null : reject(boundaryFailure(error));
  }

  const marker = WorkspaceMarkerSchema.safeParse(parsedJson(contents));

  return marker.success ? marker.data : reject('workspace_marker_invalid');
}

function parsedJson(contents: string): unknown {
  try {
    return JSON.parse(contents);
  } catch {
    return reject('workspace_marker_invalid');
  }
}

// Where the named workspaces of a project live: `workspaces.root` or a sibling folder.
export function workspacesRoot(manifest: Manifest, projectRoot: string): string {
  return resolve(projectRoot, manifest.workspaces.root ?? `../${manifest.project.id}-workspaces`);
}

export async function listNamedWorkspaces({
  manifest,
  projectRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
}): Promise<string[]> {
  const root = workspacesRoot(manifest, projectRoot);

  const names: string[] = [];

  try {
    const primaryRoot = await canonical(projectRoot);

    for (const entry of await entriesOf(root)) {
      const marker = entry.isDirectory ? await usableMarker(join(root, entry.name)) : null;

      // A folder without a usable marker, or one that belongs to another project or checkout, or
      // claims another name, is not a workspace of this project.
      if (
        marker?.project === manifest.project.id &&
        marker.workspace === entry.name &&
        (await canonical(marker.primaryRoot)) === primaryRoot
      ) {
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
  const root = workspacesRoot(manifest, projectRoot);
  const names: string[] = [];

  try {
    for (const { name } of await entriesOf(root)) {
      const folder = join(root, name);

      if (
        (await mayExist(join(folder, '.git'))) ||
        (await mayExist(join(folder, '.ace', 'workspace.json')))
      ) {
        names.push(name);
      }
    }
  } catch (error) {
    return reject(boundaryFailure(error));
  }

  return names.sort();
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
