import { dirname, join } from '@std/path';

// What the path is, without following a link; null when there is nothing there.
export async function lstat(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

// Copies a file unless something is already at the destination; says whether it copied.
export async function copyIfMissing(from: string, to: string): Promise<boolean> {
  if (await lstat(to)) {
    return false;
  }

  await Deno.mkdir(dirname(to), { recursive: true });
  await Deno.copyFile(from, to);

  return true;
}

export // Refuses to write the marker through a link: a checked-out `.ace` could point anywhere.
async function markerFolderSafe(workspaceRoot: string): Promise<boolean> {
  const folder = join(workspaceRoot, '.ace');
  const found = await lstat(folder);

  if (found && !found.isDirectory) {
    return false;
  }

  for (const file of ['.gitignore', 'workspace.json']) {
    if ((await lstat(join(folder, file)))?.isSymlink) {
      return false;
    }
  }

  return true;
}
