import { operation, Rejection } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import { remainingPaths } from '@/infrastructure/rootCleanup.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { definitionCopies } from '@/projects/definitionFiles.ts';
import { removeDisposableFolder } from '@/stacks/lib/rootCleanup.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';

type RemoveWorktreesInput = {
  runner: ProcessRunner;
  git: Git;
  workspaceRoot: string;
  composeProject: string;
  worktrees: { key: string; primaryPath: string; path: string }[];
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
  async process({
    runner,
    git,
    workspaceRoot,
    composeProject,
    worktrees,
    copies,
    discardSource,
  }: RemoveWorktreesInput) {
    // Everything that could hold work was checked above (or discarded on request), and the
    // copied environment files are untracked, so Git must be told to go on.
    const blocked: RemoveWorktreesInput['worktrees'] = [];

    for (const worktree of worktrees) {
      try {
        await git.removeWorktree(worktree.primaryPath, worktree.path, { force: true });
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

    if (blocked.length) {
      // Recheck foreign contents before authorizing removal of the whole workspace. A single
      // isolated mount handles all its blocked repositories, never one container per shard.
      const foreign = discardSource
        ? []
        : await foreignContents({
            workspaceRoot,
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
          await git.removeWorktree(primaryPath, path, { force: true, locked: true });
        } catch (error) {
          if (!(error instanceof Rejection)) {
            throw error;
          }

          throw withRemaining(error, await remainingPaths(path));
        }
      }
    }

    // What is left is Ace's own (the `.ace` folder, copied definition files); the folder goes
    // only when nothing else is in it, or when the user discarded it.
    const left =
      discardSource || !(await exists(workspaceRoot))
        ? []
        : await foreignContents({ workspaceRoot, worktrees: [], copies, identical: true });

    if (left.length) {
      rejectWithWords('workspace_dirty', left.join('\n'));
    }

    await emptyFolder(runner, workspaceRoot, composeProject);
  },
});

// Deletes the folder, through the helper that can remove what a container left as another user.
async function emptyFolder(runner: ProcessRunner, folder: string, project: string): Promise<void> {
  const cleared = await removeDisposableFolder({ folder, project, runner });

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

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}
