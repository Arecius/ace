import { resolve, SEPARATOR } from '@std/path';
import { reject } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';

// A file or folder of the machine the task's one-off container sees at the same path.
export type HostMount = { path: string; readOnly: boolean };

export type HostPlace = {
  // Where relative arguments start: the folder Ace was run from.
  directory: string;
  // Folders the container already has: an argument inside one is left as it is.
  inside: string[];
};

// The arguments of a task that declares `hostFiles`: each one that is a file or folder of the
// machine outside the project becomes its absolute path and a mount of it at that path. The
// others (an id, a flag, a path inside the project) pass as they are. Rejects with
// `host_file_path_invalid` for a path with a colon, which a Compose mount cannot name.
export async function resolveHostFiles(
  forwarded: string[],
  { directory, inside }: HostPlace,
  readOnly: boolean,
): Promise<{ forwarded: string[]; mounts: HostMount[] }> {
  const roots = (await Promise.all(inside.map(realPath))).filter((root) => root !== null);
  const paths = new Set<string>();
  const resolved: string[] = [];

  for (const argument of forwarded) {
    const path = await outsidePath(argument, directory, roots);

    if (path?.includes(':')) {
      return reject('host_file_path_invalid');
    }

    if (path !== null) {
      paths.add(path);
    }

    resolved.push(path ?? argument);
  }

  return { forwarded: resolved, mounts: [...paths].map((path) => ({ path, readOnly })) };
}

// The absolute path of an argument that names a file or folder outside `roots`, or null.
async function outsidePath(
  argument: string,
  directory: string,
  roots: string[],
): Promise<string | null> {
  if (argument.startsWith('-')) {
    return null;
  }

  const path = resolve(directory, argument);
  const real = await realPath(path);

  return real === null || roots.some((root) => within(real, root)) ? null : path;
}

function realPath(path: string): Promise<string | null> {
  return Deno.realPath(path).catch(onSystemError(null));
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root + SEPARATOR);
}
