import { operation, Rejection } from '@/core/operation.ts';
import { reachableStrictly } from '@/infrastructure/paths.ts';
import type { Git } from '@/git/git.ts';
import { ListWorktrees } from '@/git/operations/listWorktrees.ts';
import { RemoveWorktree } from '@/git/operations/removeWorktree.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { cleanupMounts, remainingPaths } from '@/infrastructure/rootCleanup.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { RemoveDisposableFolder } from '@/stacks/operations/removeDisposableFolder.ts';

type RemoveFolderInput = {
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupGit: Git;
  runner: ProcessRunner;
  context: ResolveOutput;
  repository: string;
  // The temporary folder made for one deploy, and the worktree inside it.
  folder: string;
  worktree: string;
};

// What the removal of the temporary folder left, and whether the helper that empties it finished.
export type Cleanup = { remaining: string[]; helperComplete: boolean };

// What the removal found on its way, as the fields of a refusal.
type Found = { cleanupRemaining?: string[]; cleanupHelperComplete?: boolean };

/**
 * Deploys.RemoveFolder: removes the temporary folder of a deploy and the worktree inside it,
 * whatever the script left there, and checks that nothing of it remains.
 *
 * @returns What was left (`remaining`) and whether the helper that empties the folder finished.
 * @error `cleanup_incomplete`: the folder could not be removed; the fields are `cleanupRemaining`,
 *   `cleanupHelperComplete` when the helper ran, `cleanupComplete` and `worktree` (the folder).
 */
export const RemoveFolder = operation({
  name: 'Deploys.RemoveFolder',

  process,
});

async function process(input: RemoveFolderInput): Promise<Cleanup> {
  const found: Found = {};

  if (await removeOwnFolder(input, found)) {
    return {
      remaining: found.cleanupRemaining as string[],
      helperComplete: found.cleanupHelperComplete as boolean,
    };
  }

  throw new Rejection(['cleanup_incomplete'], {
    fields: {
      ...found,
      cleanupComplete: false,
      worktree: input.folder,
      cleanupRemaining: [
        ...new Set([...(found.cleanupRemaining ?? []), ...(await remainingPaths(input.folder))]),
      ],
    },
  });
}

// The worktree sits in a folder made for this one deploy, which nothing else can name: removing
// by that path leaves every other worktree of the repository alone, as a prune would not, and
// every other folder of the temporary folder. A script may lock the worktree, leave folders that
// cannot be emptied or remove the worktree itself, and an interrupted `git worktree add` leaves
// a folder Git no longer knows.
async function removeOwnFolder(input: RemoveFolderInput, found: Found): Promise<boolean> {
  const { cleanupGit, runner, context, repository, folder, worktree } = input;

  if (await blocked(folder, found)) {
    return false;
  }

  await removeWorktree(cleanupGit, repository, worktree);

  if (await blocked(folder, found)) {
    return false;
  }

  try {
    await Deno.remove(folder, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      if (await blocked(folder, found)) {
        return false;
      }

      // Keep the host-only repair for folders owned by the invoking user. Root-owned
      // directories refuse chmod and fall through to the bounded container helper.
      await tolerated(repairWorktreePermissions.bind(null, runner, repository, folder));
    }
  }

  const remaining = await RemoveDisposableFolder.execute({
    folder,
    project: context.composeProject,
    runner,
  });

  Object.assign(found, { cleanupRemaining: remaining.remaining });
  Object.assign(found, { cleanupHelperComplete: remaining.complete });
  // Removing an absent path also removes its own stale Git registration, without pruning
  // registrations belonging to other invocations.
  await removeWorktree(cleanupGit, repository, worktree);

  // Asked whatever the helper found, as before.
  const unlisted = await unregistered(cleanupGit, repository, worktree);

  return remaining.complete && unlisted && !(await reachableStrictly(folder));
}

async function blocked(folder: string, found: Found): Promise<boolean> {
  const mounts = await cleanupMounts(folder);

  if (mounts.length) {
    Object.assign(found, { cleanupRemaining: mounts });
  }

  return mounts.length > 0;
}

async function removeWorktree(git: Git, repository: string, worktree: string): Promise<void> {
  await tolerated(() =>
    RemoveWorktree.execute({ git, repository, path: worktree, force: true, locked: true }),
  );
}

// A step whose refusal changes nothing: the removal goes on and checks the result itself.
async function tolerated(step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }
  }
}

// Whether Git no longer lists the worktree; false when it cannot say.
async function unregistered(git: Git, repository: string, worktree: string): Promise<boolean> {
  try {
    return !(await ListWorktrees.execute({ git, repository })).includes(worktree);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return false;
  }
}

function repairWorktreePermissions(
  runner: ProcessRunner,
  repository: string,
  folder: string,
): Promise<ProcessOutcome> {
  return runner.run({
    executable: '/bin/sh',
    argv: ['-c', 'chmod -R u+rwx "$0"', folder],
    cwd: repository,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 60000,
    signal: new AbortController().signal,
  });
}
