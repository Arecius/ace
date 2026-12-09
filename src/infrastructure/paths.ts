import { dirname, isAbsolute, relative, resolve, SEPARATOR } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';

export function contains(root: string, path: string): boolean {
  const difference = relative(root, path);

  return (
    difference === '' ||
    (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${SEPARATOR}`))
  );
}

export async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);

  try {
    return await Deno.realPath(absolute);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }

    const parent = dirname(absolute);

    if (parent === absolute) {
      throw error;
    }

    return resolve(await canonical(parent), relative(parent, absolute));
  }
}

export async function containedPath(root: string, path: string): Promise<string | null> {
  const actual = await canonical(resolve(root, path));

  return !path.includes('\0') && contains(await canonical(root), actual) ? actual : null;
}

// Whether something is at the path, links not followed; a path the system refuses to show counts as
// nothing there.
export async function exists(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(onSystemError(null))) !== null;
}

// Whether the path leads to something, following links; a refusal counts as nothing there.
export async function reachable(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(onSystemError(null))) !== null;
}

// Whether something is at the path, links not followed: only a missing path is a no, any other
// refusal is thrown.
export async function existsStrictly(path: string): Promise<boolean> {
  return (await lstat(path)) !== null;
}

// Whether the path leads to something, following links: only a missing path is a no, any other
// refusal is thrown.
export async function reachableStrictly(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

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

export async function isFile(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(onSystemError(null)))?.isFile ?? false;
}

export async function isLink(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(onSystemError(null)))?.isSymlink === true;
}

// Whether `path` is a link to the file `file` names.
export async function leadsTo(path: string, file: string): Promise<boolean> {
  return (await isLink(path)) && (await canonical(path)) === (await canonical(file));
}

// Whether `path` is a link that leads out of the folder.
export async function linksOut(path: string, folder: string): Promise<boolean> {
  return (await isLink(path)) && !contains(await canonical(folder), await canonical(path));
}

export async function leadsNowhere(path: string): Promise<boolean> {
  return (await isLink(path)) && !(await reachable(path));
}

// The entries of a folder; none when the folder is not there, the only missing thing that is no
// refusal.
export async function folderEntries(folder: string): Promise<Deno.DirEntry[]> {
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

// The text of a file; null when it cannot be read.
export async function fileText(path: string): Promise<string | null> {
  return Deno.readTextFile(path).catch(onSystemError(null));
}
