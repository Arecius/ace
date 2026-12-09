import { dirname, isAbsolute, relative, resolve, SEPARATOR } from '@std/path';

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

// Whether anything is at `path`; a symbolic link counts by what it points at.
export async function pathExists(path: string): Promise<boolean> {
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
