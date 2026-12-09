import { join } from '@std/path';
import { reject } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import { folderEntries } from '@/infrastructure/paths.ts';
import { boundaryFailure } from '@/projects/lib/boundaryFailure.ts';
import { workspacesRoot } from '@/projects/queries/workspacesRoot.ts';
import type { Manifest } from '@/projects/schemas.ts';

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
    for (const { name } of await folderEntries(root)) {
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
