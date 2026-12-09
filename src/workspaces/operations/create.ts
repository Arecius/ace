import { operation, reject, Rejection, rejectWith } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { Select } from '@/projects/operations/select.ts';
import { unfinished } from '@/workspaces/queries/unfinished.ts';
import { Ensure, type WorkspaceStart } from '@/workspaces/operations/ensure.ts';

type CreateInput = {
  git: Git;
  // Where the command was run; the project is found from it.
  directory: string;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
  notice?: NoticeSink;
};

export type CreatedWorkspace = {
  name: string;
  workspaceRoot: string;
  created: boolean;
} & Partial<WorkspaceStart>;

// What the validation found: the workspace that already exists, or the project to create it in.
type Found = { existing: ResolveOutput } | { project: ResolveOutput };

/**
 * Workspaces.Create: makes the named workspace of the project without starting it. An existing
 * workspace is left exactly as it is; one whose creation stopped half way is finished.
 *
 * @returns The name and the folder of the workspace, whether this call created it, and what the
 *   worktree it made of the project's own checkout starts from (`WorkspaceStart`).
 * @error `arguments_invalid`: branches were given for a workspace that already exists.
 * @error `workspace_default_protected`: `default` is the project's own checkout, never a named
 *   workspace.
 * @error Those of `Projects.Select` other than `workspace_not_found`, and those of
 *   `Workspaces.Ensure`, pass through.
 */
export const Create = operation({
  name: 'Workspaces.Create',
  validate,
  process,
});

async function validate(input: CreateInput): Promise<Found> {
  const { directory, name, branches } = input;

  if (name === 'default') {
    return reject('workspace_default_protected');
  }

  const existing = await selectedIfExists(directory, name);

  // One whose creation stopped half way is created again, which finishes it.
  if (existing && !(await unfinished(existing.workspaceRoot))) {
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

async function process(input: CreateInput, found: Found): Promise<CreatedWorkspace> {
  const { git, name, branches, notice } = input;

  if ('existing' in found) {
    return { name, workspaceRoot: found.existing.workspaceRoot, created: false };
  }

  const context = found.project;
  const { workspaceRoot, start } = await Ensure.execute({ git, context, name, branches, notice });

  return { name, workspaceRoot, ...start, created: true };
}

async function selectedIfExists(directory: string, name: string): Promise<ResolveOutput | null> {
  try {
    return await Select.execute({ directory, workspace: name });
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'workspace_not_found')) {
      return null;
    }

    throw error;
  }
}
