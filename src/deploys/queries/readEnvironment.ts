import { resolve } from '@std/path';
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { FetchEnvironmentFiles } from '@/tasks/operations/fetchEnvironmentFiles.ts';

// Deno refuses to start a program with one of these under a scoped --allow-run, in any case and
// with white space around the name, unless its value is blank.
const loaderVariable = /^\p{White_Space}*(LD_|DYLD_)/iu;
const notBlank = /\P{White_Space}/u;

const fileRefusals: Record<string, string> = {
  environment_file_missing: 'deploy_environment_file_missing',
  dotenv_malformed: 'deploy_environment_file_malformed',
};

// The environment files in order, then whether those variables and the host's can be passed on. A
// failure names the file or the variable, never a value, and no parser message is carried over.
export async function readEnvironment(
  folder: string,
  files: string[],
  record: (name: string, error: RejectionError | null) => void,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};

  for (const file of files) {
    const error = await addFile(values, resolve(folder, file));

    record(`environment file ${file}`, error ? { id: error, file } : null);
  }

  const variables = Object.entries({ ...Deno.env.toObject(), ...values });

  const blocked = variables.find(isBlockedVariable);

  const unusable = variables.find(containsNull);

  record(
    'variables can be passed on',
    blocked ? { id: 'deploy_environment_refused', variable: blocked[0] } : null,
  );

  record(
    'values can be passed on',
    unusable ? { id: 'deploy_environment_value_refused', variable: unusable[0] } : null,
  );

  return values;
}

// Adds a file's variables to `values`. The identifier of what refused the file, or null.
async function addFile(values: Record<string, string>, path: string): Promise<string | null> {
  try {
    Object.assign(values, ...(await FetchEnvironmentFiles.execute({ paths: [path] })));

    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return fileRefusals[error.errors[0].id] ?? 'deploy_environment_file_unreadable';
  }
}

function containsNull([, value]: [string, string]): boolean {
  return value.includes('\0');
}

function isBlockedVariable([key, value]: [string, string]): boolean {
  return loaderVariable.test(key) && notBlank.test(value);
}
