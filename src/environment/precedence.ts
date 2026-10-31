import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { parseDotenv } from '@/environment/dotenv.ts';

type Environment = Record<string, string>;

// Reads task environment files in order into plain values; nothing reaches Deno.env.
export async function loadEnvironmentFiles(
  paths: string[],
): Promise<OperationResult<Environment[]>> {
  const parsed: Environment[] = [];

  for (const path of paths) {
    let text: string;

    try {
      // Reading a FIFO would wait for a writer.
      if (!(await Deno.stat(path)).isFile) {
        return fail('environment_file_unreadable');
      }

      text = await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return fail('environment_file_missing');
      }

      if (error instanceof Deno.errors.PermissionDenied) {
        return fail('permission_required');
      }

      return fail('environment_file_unreadable');
    }

    const values = parseDotenv(text);

    if (!values.success) {
      return values;
    }

    parsed.push(values.data);
  }

  return succeed(parsed);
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
