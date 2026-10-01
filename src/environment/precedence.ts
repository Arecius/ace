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
      text = await Deno.readTextFile(path);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return fail('environment_file_missing');
      }

      if (
        error instanceof Deno.errors.PermissionDenied ||
        error instanceof Deno.errors.NotCapable
      ) {
        return fail('permission_required');
      }

      throw error;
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
// endpoint bindings for that service. `overrides` is the task-only layer the override file carries.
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
