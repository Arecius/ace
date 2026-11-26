import { reject } from '@/core/operation.ts';
import { parseDotenv } from '@/core/dotenv.ts';

type Environment = Record<string, string>;

// Reads task environment files in order into plain values; nothing reaches Deno.env. Rejects with
// `environment_file_missing`, `permission_required`, `environment_file_unreadable` or what the
// dotenv parser refuses.
export async function loadEnvironmentFiles(paths: string[]): Promise<Environment[]> {
  const parsed: Environment[] = [];

  for (const path of paths) {
    const read = parseDotenv(await readEnvironmentFile(path));

    if (!read.success) {
      reject(...read.errors);
    }

    parsed.push(read.data);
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

// design.md §15.2: service Compose environment → task files in order → task inline environment →
// endpoint bindings for that service. `overrides` is the task-only layer: what the task adds on top
// of the service's own Compose environment.
export function resolveTaskEnvironment({
  service,
  files,
  inline,
  bindings,
}: {
  service: Environment;
  files: Environment[];
  inline: Environment;
  bindings: Environment;
}): { effective: Environment; overrides: Environment } {
  const overrides = Object.assign({}, ...files, inline, bindings) as Environment;

  return { effective: { ...service, ...overrides }, overrides };
}

// `-e KEY=VALUE` pairs for `compose run` and `compose exec`: the values travel on the command line,
// never through a generated file.
export function environmentArguments(environment: Environment): string[] {
  return Object.entries(environment).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
}
