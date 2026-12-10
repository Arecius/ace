import { reject } from '@/core/operation.ts';
import { parseDotenv } from '@/core/dotenv.ts';

type Environment = Record<string, string>;

// Reads task environment files in order into plain values; nothing reaches Deno.env. Rejects with
// `environment_file_missing`, `permission_required`, `environment_file_unreadable` or what the
// dotenv parser refuses.
export async function loadEnvironmentFiles(paths: string[]): Promise<Environment[]> {
  const parsed: Environment[] = [];

  for (const path of paths) {
    parsed.push(parseDotenv(await readEnvironmentFile(path)));
  }

  return parsed;
}

async function readEnvironmentFile(path: string): Promise<string> {
  let regular: boolean;

  try {
    // Reading a FIFO would wait for a writer.
    regular = (await Deno.stat(path)).isFile;
  } catch (error) {
    return reject(unreadableAs(error));
  }

  if (!regular) {
    return reject('environment_file_unreadable');
  }

  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    return reject(unreadableAs(error));
  }
}

function unreadableAs(error: unknown): string {
  if (error instanceof Deno.errors.NotFound) {
    return 'environment_file_missing';
  }

  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  return 'environment_file_unreadable';
}
