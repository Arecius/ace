import { operation, Rejection } from '@/core/operation.ts';
import type { Git } from '@/git/git.ts';
import { RemoveWorktree } from '@/git/operations/removeWorktree.ts';
import { reachableStrictly } from '@/infrastructure/paths.ts';
import { remainingPaths } from '@/infrastructure/rootCleanup.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { definitionCopies } from '@/workspaces/lib/definitionCopies.ts';
import { RemoveDisposableFolder } from '@/stacks/operations/removeDisposableFolder.ts';
import { foreignContents } from '@/workspaces/queries/contents.ts';
import { rejectWithWords } from '@/workspaces/lib/refusal.ts';

type Worktree = { key: string; primaryPath: string; path: string };

type RemoveWorktreesInput = {
  runner: ProcessRunner;
  git: Git;
  workspaceRoot: string;
  projectDirectory: string;
  composeProject: string;
  worktrees: Worktree[];
  copies: ReturnType<typeof definitionCopies>;
  discardSource: boolean;
};

/**
 * Workspaces.RemoveWorktrees: removes worktrees and the workspace folder after validation.
 * @returns Nothing.
 * @error `workspace_dirty`: new foreign contents appeared during removal.
 * @error `permission_denied`: a worktree or folder could not be removed.
 * @error Other Git rejections pass through with the paths remaining on disk.
 */
export const RemoveWorktrees = operation({
  name: 'Workspaces.RemoveWorktrees',
  process,
});

async function process(input: RemoveWorktreesInput): Promise<void> {
  const { runner, workspaceRoot, projectDirectory, composeProject, copies, discardSource } = input;

  const blocked = await removeWorktrees(input);

  if (blocked.length) {
    await removeBlocked(input, blocked);
  }

  // What is left is Ace's own (the `.ace` folder, copied definition files); the folder goes
  // only when nothing else is in it, or when the user discarded it.
  const left =
    discardSource || !(await reachableStrictly(workspaceRoot))
      ? []
      : await foreignContents({
          workspaceRoot,
          projectDirectory,
          worktrees: [],
          copies,
          identical: true,
        });

  if (left.length) {
    rejectWithWords('workspace_dirty', left.join('\n'));
  }

  await emptyFolder(runner, workspaceRoot, composeProject);
}

// Everything that could hold work was checked above (or discarded on request), and the copied
// environment files are untracked, so Git must be told to go on. The worktrees a permission
// refusal blocked are given back.
async function removeWorktrees(input: RemoveWorktreesInput): Promise<Worktree[]> {
  const { git, worktrees } = input;
  const blocked: Worktree[] = [];

  for (const worktree of worktrees) {
    try {
      await RemoveWorktree.execute({
        git,
        repository: worktree.primaryPath,
        path: worktree.path,
        force: true,
      });
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      if (error.errors.some(({ id }) => id === 'permission_denied')) {
        blocked.push(worktree);
      } else {
        throw withRemaining(error, await remainingPaths(worktree.path));
      }
    }
  }

  return blocked;
}

// Recheck foreign contents before authorizing removal of the whole workspace. A single isolated
// mount handles all its blocked repositories, never one container per shard.
async function removeBlocked(input: RemoveWorktreesInput, blocked: Worktree[]): Promise<void> {
  const { runner, git, workspaceRoot, projectDirectory, composeProject } = input;
  const { worktrees, copies, discardSource } = input;

  const foreign = discardSource
    ? []
    : await foreignContents({
        workspaceRoot,
        projectDirectory,
        worktrees: worktrees.map(({ path }) => path),
        copies,
        identical: true,
      });

  if (foreign.length) {
    rejectWithWords('workspace_dirty', foreign.join('\n'));
  }

  await emptyFolder(runner, workspaceRoot, composeProject);

  for (const { primaryPath, path } of blocked) {
    try {
      await RemoveWorktree.execute({
        git,
        repository: primaryPath,
        path,
        force: true,
        locked: true,
      });
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      throw withRemaining(error, await remainingPaths(path));
    }
  }
}

// Deletes the folder, through the helper that can remove what a container left as another user.
async function emptyFolder(runner: ProcessRunner, folder: string, project: string): Promise<void> {
  const cleared = await RemoveDisposableFolder.execute({ folder, project, runner });

  if (!cleared.complete) {
    rejectWithWords(
      'permission_denied',
      cleared.remaining.join('\n') || 'Cleanup helper failed.',
      remainingFields(cleared.remaining),
    );
  }
}

// A refusal of Git with what the removal left on disk added to its fields.
function withRemaining(error: Rejection, paths: string[]): Rejection {
  return new Rejection(error.errors, {
    fields: { ...error.fields, ...remainingFields(paths) },
    details: error.details,
  });
}

// What a removal that stopped half way left on disk, for the report.
function remainingFields(paths: string[]) {
  return { cleanupComplete: false, cleanupRemaining: paths };
}
