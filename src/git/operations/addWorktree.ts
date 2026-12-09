import { operation, reject, Rejection } from '@/core/operation.ts';
import { execute, type Git, probe, refine, refined } from '@/git/lib/client.ts';

export type AddWorktreeInput = {
  git: Git;
  primaryPath: string;
  workspacePath: string;
  branch: string;
  // What a new branch starts from; empty for origin's default branch.
  baseRef: string;
};

export type GitRepository = {
  primaryPath: string;
  workspacePath: string;
  branch: string;
  baseCommit: string;
  // The branch of this name that was already there; null when it was made from the base ref.
  existing: 'branch' | 'origin_branch' | null;
};

type Base = Pick<GitRepository, 'baseCommit' | 'existing'>;

/**
 * Git.AddWorktree: checks a branch out in a new worktree of a repository: the local branch of that
 * name when there is one, else origin's, tracked, else a new one from the base ref.
 *
 * @returns The worktree, with the commit it started from and which branch was already there.
 * @error `branch_invalid`: the branch or the base ref is not a usable name.
 * @error `source_missing`: the repository's path is not the top of its checkout.
 * @error `base_ref_unresolved`: the base ref names no commit, or there is none and origin has no
 *   default branch.
 * @error `workspace_path_exists`: Git refused the folder because something is already there.
 * @error `branch_in_use`: the branch is checked out in another worktree.
 * @error `git_failed`: Git refused in any other way; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const AddWorktree = operation({
  name: 'Git.AddWorktree',
  context: ({ primaryPath, workspacePath, branch }: AddWorktreeInput) => ({
    primaryPath,
    workspacePath,
    branch,
  }),
  validate,
  process,
});

async function validate(input: AddWorktreeInput): Promise<Base> {
  const { git, primaryPath, branch, baseRef } = input;

  if (
    !branch ||
    branch.startsWith('-') ||
    branch.includes('\0') ||
    baseRef.startsWith('-') ||
    baseRef.includes('\0')
  ) {
    reject('branch_invalid');
  }

  await refined(
    'branch_invalid',
    execute.bind(null, git, primaryPath, ['check-ref-format', '--branch', branch]),
  );

  const topLevel = await execute(git, primaryPath, [
    '-C',
    primaryPath,
    'rev-parse',
    '--show-toplevel',
  ]);

  if (topLevel !== primaryPath) {
    reject('source_missing');
  }

  const existing = await existingBranch(input);
  const baseTarget = await baseOf(input, existing);

  const baseCommit = await refined(
    'base_ref_unresolved',
    execute.bind(null, git, primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--verify',
      `${baseTarget}^{commit}`,
    ]),
  );

  return { baseCommit, existing };
}

async function process(input: AddWorktreeInput, base: Base): Promise<GitRepository> {
  const { git, primaryPath, workspacePath, branch } = input;

  // A folder deleted by hand leaves its worktree registered, which makes Git refuse the path;
  // pruning only forgets worktrees whose folder is gone.
  if (await missingOrEmpty(workspacePath)) {
    await execute(git, primaryPath, ['-C', primaryPath, 'worktree', 'prune']);
  }

  await addOrRefuse(git, primaryPath, addArguments(input, base));

  return { primaryPath, workspacePath, branch, ...base };
}

// Which branch of this name is already there: the local one wins over origin's.
async function existingBranch(input: AddWorktreeInput): Promise<GitRepository['existing']> {
  const { git, primaryPath, branch } = input;

  const local = await probe(git, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/heads/${branch}`,
  ]);

  const remote = await probe(git, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/remotes/origin/${branch}`,
  ]);

  if (local !== null) {
    return 'branch';
  }

  return remote !== null ? 'origin_branch' : null;
}

// The ref the worktree starts from; origin's default branch when there is no other. The full ref
// names: a tag of the same name would win over the short one.
async function baseOf(
  input: AddWorktreeInput,
  existing: GitRepository['existing'],
): Promise<string> {
  const { git, primaryPath, branch, baseRef } = input;

  if (existing === 'branch') {
    return `refs/heads/${branch}`;
  }

  if (existing === 'origin_branch') {
    return `refs/remotes/origin/${branch}`;
  }

  if (baseRef) {
    return baseRef;
  }

  const remoteHead = await probe(git, primaryPath, [
    '-C',
    primaryPath,
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
  ]);

  return remoteHead ?? reject('base_ref_unresolved');
}

function addArguments(input: AddWorktreeInput, { baseCommit, existing }: Base): string[] {
  const { primaryPath, workspacePath, branch } = input;

  if (existing === 'branch') {
    return ['-C', primaryPath, 'worktree', 'add', workspacePath, branch];
  }

  if (existing === 'origin_branch') {
    return [
      '-C',
      primaryPath,
      'worktree',
      'add',
      '--track',
      '-b',
      branch,
      workspacePath,
      `origin/${branch}`,
    ];
  }

  return ['-C', primaryPath, 'worktree', 'add', '-b', branch, workspacePath, baseCommit];
}

async function addOrRefuse(git: Git, primaryPath: string, args: string[]): Promise<void> {
  try {
    await execute(git, primaryPath, args);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    const stderr = error.details?.stderr ?? '';

    if (/already exists/i.test(stderr)) {
      throw refine(error, 'workspace_path_exists');
    }

    // Only a branch that is checked out in another worktree is `branch_in_use`; any other
    // refusal stays Git's own `git_failed` with its message.
    throw /already (checked out|used by worktree)/i.test(stderr)
      ? refine(error, 'branch_in_use')
      : error;
  }
}

async function missingOrEmpty(path: string): Promise<boolean> {
  try {
    return (await Array.fromAsync(Deno.readDir(path))).length === 0;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return true;
    }

    throw error;
  }
}
