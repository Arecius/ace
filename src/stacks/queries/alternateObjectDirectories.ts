import { join, resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';

// Git resolves relative alternates from the object directory containing info/alternates.
export async function alternateObjectDirectories(
  objects: string,
  warn: (message: string) => void = warnOnStderr,
): Promise<string[]> {
  const visited = new Set([await canonical(objects)]);

  return alternatesIn(resolve(objects), visited, warn);
}

function warnOnStderr(message: string): void {
  Deno.stderr.writeSync(new TextEncoder().encode(`${message}\n`));
}

async function readText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.IsADirectory) {
      return null;
    }

    throw error;
  }
}

// The alternates the directory names, each followed by the ones it names in turn; `visited` keeps
// a directory from being walked twice.
async function alternatesIn(
  directory: string,
  visited: Set<string>,
  warn: (message: string) => void,
): Promise<string[]> {
  const text = await readText(join(directory, 'info', 'alternates'));
  const directories: string[] = [];

  for (const line of text?.split(/\r?\n/) ?? []) {
    directories.push(...(await alternateOf(directory, line.trim(), visited, warn)));
  }

  return directories;
}

async function alternateOf(
  directory: string,
  entry: string,
  visited: Set<string>,
  warn: (message: string) => void,
): Promise<string[]> {
  if (!entry || entry.startsWith('#')) {
    return [];
  }

  // Git requests this spelling inside the container, even when the host path is a symlink.
  const alternate = resolve(directory, entry);
  const identity = await canonical(alternate);

  if (visited.has(identity)) {
    return [];
  }

  visited.add(identity);

  const exists = await Deno.stat(alternate).catch(missingAsNull);

  if (!exists?.isDirectory) {
    warn(`Warning: skipping missing Git alternate object directory: ${alternate}`);

    return [];
  }

  return [alternate, ...(await alternatesIn(alternate, visited, warn))];
}
