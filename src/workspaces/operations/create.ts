import { operation, reject, Rejection, rejectWith } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { createSelect } from '@/projects/operations/select.ts';
import { createEnsure } from '@/workspaces/operations/ensure.ts';

type CreateInput = {
  // Where the command was run; the project is found from it.
  directory: string;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
};

export type CreatedWorkspace = { name: string; workspaceRoot: string; created: boolean };

// What the validation found: the workspace that already exists, or the project to create it in.
type Found = { existing: ResolveOutput } | { project: ResolveOutput };

/**
 * Workspaces.Create: makes the named workspace of the project without starting it. An existing
 * workspace is left exactly as it is.
 *
 * @returns The name and the folder of the workspace, and whether this call created it.
 * @error `arguments_invalid`: branches were given for a workspace that already exists.
 * @error `workspace_default_protected`: `default` is the project's own checkout, never a named
 *   workspace.
 * @error Those of `Projects.Select` other than `workspace_not_found`, and those of
 *   `Workspaces.Ensure`, pass through.
 */
export function createCreate({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const Select = createSelect({ trace });
  const Ensure = createEnsure({ runner, signal, trace });

  return operation({
    name: 'Workspaces.Create',
    trace,
    validate,

    async process({ name, branches }: CreateInput, found): Promise<CreatedWorkspace> {
      if ('existing' in found) {
        return { name, workspaceRoot: found.existing.workspaceRoot, created: false };
      }

      const ensured = await Ensure.execute({ context: found.project, name, branches });

      return { name, ...ensured, created: true };
    },
  });

  async function validate({ directory, name, branches }: CreateInput): Promise<Found> {
    if (name === 'default') {
      return reject('workspace_default_protected');
    }

    const existing = await selectedIfExists(directory, name);

    if (existing) {
      if (Object.keys(branches).length > 0) {
        return rejectWith('arguments_invalid', {
          arguments: {
            problem: '--branch only goes with workspace create when it creates that workspace.',
            usage: null,
          },
        });
      }

      return { existing };
    }

    return { project: await Select.execute({ directory }) };
  }

  async function selectedIfExists(directory: string, name: string): Promise<ResolveOutput | null> {
    try {
      return await Select.execute({ directory, workspace: name });
    } catch (error) {
      if (
        error instanceof Rejection &&
        error.errors.some(({ id }) => id === 'workspace_not_found')
      ) {
        return null;
      }

      throw error;
    }
  }
}
