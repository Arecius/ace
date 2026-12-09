import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import { isAbsolute } from '@std/path';
import { gitTooOld, minimumGitVersion, parseGitVersion } from '@/core/gitVersion.ts';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';

import { rejectWithOutput } from '@/infrastructure/rejection.ts';
import { cleanupMounts } from '@/infrastructure/rootCleanup.ts';

export type GitRepository = {
  primaryPath: string;
  workspacePath: string;
  branch: string;
  baseCommit: string;
  // The branch of this name that was already there; null when it was made from the base ref.
  existing: 'branch' | 'origin_branch' | null;
};

export type GitDependencies = {
  runner: ProcessRunner;
  signal: AbortSignal;
};

// A fetch or a full checkout can take far longer than a look at the repository.
export const slowGitTimeoutMs = 600000;

// A tag push or remote tag read must not hold the command up for long, but an SSH agent may wait
// for the user to approve the key first.
export const tagTimeoutMs = 120000;

// A refusal by git itself takes the caller's identifier and keeps git's own message; anything else
// (a permission refusal, a spawn failure) keeps its own identifier.
function refine(rejection: Rejection, error: string): Rejection {
  return rejection.errors[0].id === 'git_failed'
    ? new Rejection([error], { fields: rejection.fields, details: rejection.details })
    : rejection;
}

export async function refined<T>(error: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (thrown) {
    throw thrown instanceof Rejection ? refine(thrown, error) : thrown;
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

// Nobody is there to answer a prompt, and a deadline must not be spent waiting for one.
export function withoutPrompts() {
  return { ...hostEnvironment(), GIT_TERMINAL_PROMPT: '0' };
}

export type Git = ReturnType<typeof createGit>;

// The handle every operation of `git` runs Git through. Outside this domain it is only passed on.
export function createGit(deps: GitDependencies) {
  return {
    runner: deps.runner,
    signal: deps.signal,
    // For an operation that changes something before it first uses a repository.
    requireSupported: (path: string) => requireSupportedGit(deps, path),
    worktree: (...args: Tail<Parameters<typeof worktree>>) => worktree(deps, ...args),
    removeWorktree: (...args: Tail<Parameters<typeof removeWorktree>>) =>
      removeWorktree(deps, ...args),
    repairWorktree: (...args: Tail<Parameters<typeof repairWorktree>>) =>
      repairWorktree(deps, ...args),
  };
}

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

// The installed version as read, once for each runner; null when it could not be read.
const installedVersions = new WeakMap<ProcessRunner, string | null>();

// Refuses a Git older than Ace works with. One whose version cannot be read is let through.
export async function requireSupportedGit(deps: GitDependencies, cwd: string): Promise<void> {
  if (!installedVersions.has(deps.runner)) {
    const asked = await launchGit(deps, cwd, ['--version']);
    const read = processSucceeded(asked) ? parseGitVersion(asked.stdout) : null;

    installedVersions.set(deps.runner, read);
  }

  const installed = installedVersions.get(deps.runner);

  if (installed && gitTooOld(installed)) {
    reject({ id: 'git_too_old', installed, minimum: minimumGitVersion });
  }
}

// Every use of a repository goes through here or `checkoutTop`, so this is where Git is checked.
export async function runGit(
  deps: GitDependencies,
  cwd: string,
  ...rest: [argv: string[], timeoutMs?: number, group?: boolean, env?: Record<string, string>]
): Promise<ProcessOutcome> {
  await requireSupportedGit(deps, cwd);

  return launchGit(deps, cwd, ...rest);
}

export async function launchGit(
  deps: GitDependencies,
  cwd: string,
  argv: string[],
  timeoutMs = 30000,
  group = false,
  env = hostEnvironment(),
): Promise<ProcessOutcome> {
  const { runner, signal } = deps;

  const outcome = await runner.run({
    executable: 'git',
    argv,
    cwd,
    env,
    stdin: 'closed',
    output: 'capture',
    timeoutMs,
    signal,
    group,
  });

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (outcome.timedOut) {
    reject('operation_timeout');
  }

  return outcome;
}

export async function execute(
  deps: GitDependencies,
  cwd: string,
  argv: string[],
  timeoutMs?: number,
  group?: boolean,
  env?: Record<string, string>,
): Promise<string> {
  const outcome = await runGit(deps, cwd, argv, timeoutMs, group, env);

  return processSucceeded(outcome)
    ? outcome.stdout.trim()
    : rejectTool('git', 'git_failed', outcome);
}

export async function probe(
  deps: GitDependencies,
  cwd: string,
  argv: string[],
): Promise<string | null> {
  const outcome = await runGit(deps, cwd, [...argv.slice(0, -1), '--quiet', ...argv.slice(-1)]);

  if (processSucceeded(outcome)) {
    return outcome.stdout.trim();
  }

  return outcome.exitCode === 1 && !outcome.signal
    ? null
    : rejectTool('git', 'git_failed', outcome);
}

async function worktree(
  deps: GitDependencies,
  input: {
    primaryPath: string;
    workspacePath: string;
    branch: string;
    baseRef: string;
  },
): Promise<GitRepository> {
  const { primaryPath, workspacePath, branch, baseRef } = input;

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
    execute.bind(null, deps, primaryPath, ['check-ref-format', '--branch', branch]),
  );

  const topLevel = await execute(deps, primaryPath, [
    '-C',
    primaryPath,
    'rev-parse',
    '--show-toplevel',
  ]);

  if (topLevel !== primaryPath) {
    reject('source_missing');
  }

  const localBranch = await probe(deps, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/heads/${branch}`,
  ]);

  const remoteBranch = await probe(deps, primaryPath, [
    '-C',
    primaryPath,
    'show-ref',
    '--verify',
    `refs/remotes/origin/${branch}`,
  ]);

  const localExists = localBranch !== null;
  const remoteExists = remoteBranch !== null;
  let selectedBase = baseRef;

  if (!localExists && !remoteExists && !selectedBase) {
    const remoteHead = await probe(deps, primaryPath, [
      '-C',
      primaryPath,
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
    ]);

    if (remoteHead === null) {
      reject('base_ref_unresolved');
    }

    selectedBase = remoteHead;
  }

  let baseTarget = selectedBase;
  let existing: GitRepository['existing'] = null;

  // The full ref names: a tag of the same name would win over the short one.
  if (localExists) {
    baseTarget = `refs/heads/${branch}`;
    existing = 'branch';
  } else if (remoteExists) {
    baseTarget = `refs/remotes/origin/${branch}`;
    existing = 'origin_branch';
  }

  const base = await refined(
    'base_ref_unresolved',
    execute.bind(null, deps, primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--verify',
      `${baseTarget}^{commit}`,
    ]),
  );

  // A folder deleted by hand leaves its worktree registered, which makes Git refuse the path;
  // pruning only forgets worktrees whose folder is gone.
  if (await missingOrEmpty(workspacePath)) {
    await execute(deps, primaryPath, ['-C', primaryPath, 'worktree', 'prune']);
  }

  let args = ['-C', primaryPath, 'worktree', 'add', '-b', branch, workspacePath, base];

  if (localExists) {
    args = ['-C', primaryPath, 'worktree', 'add', workspacePath, branch];
  } else if (remoteExists) {
    args = [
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

  try {
    await execute(deps, primaryPath, args);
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

  return {
    primaryPath,
    workspacePath,
    branch,
    baseCommit: base,
    existing,
  };
}

// The folders of every worktree registered to a repository, its own checkout included.
export async function worktreeFolders(
  deps: GitDependencies,
  primaryPath: string,
): Promise<string[]> {
  const listed = await runGit(deps, primaryPath, [
    '-C',
    primaryPath,
    'worktree',
    'list',
    '--porcelain',
    '-z',
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('git', 'git_failed', listed);
  }

  return listed.stdout
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
}

// Rewrites Git's two links between a repository and a worktree after either one moved.
async function repairWorktree(
  deps: GitDependencies,
  repository: string,
  path: string,
): Promise<void> {
  await execute(deps, repository, ['-C', repository, 'worktree', 'repair', path]);
}

// Git refuses a worktree with modified or untracked files unless force is passed explicitly, and
// a locked one unless it is passed twice.
async function removeWorktree(
  deps: GitDependencies,
  repository: string,
  path: string,
  { force = false, locked = false }: { force?: boolean; locked?: boolean } = {},
): Promise<void> {
  if (!isAbsolute(repository) || !isAbsolute(path)) {
    reject('repository_path_invalid');
  }

  const mounts = await cleanupMounts(path);

  if (mounts.length) {
    rejectWithOutput('permission_denied', { stderr: mounts.join('\n'), exitCode: null });
  }

  try {
    await execute(deps, repository, [
      '-C',
      repository,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      ...(locked ? ['--force'] : []),
      path,
    ]);
  } catch (refusal) {
    if (!(refusal instanceof Rejection)) {
      throw refusal;
    }

    // Git can delete its registration before failing to unlink root-written contents.
    // After the caller cleared that exact folder, an absent and unregistered worktree is
    // already removed. Never prune other runs' registrations to repair this one.
    const absent = await Deno.lstat(path).then(
      () => false,
      (error) => error instanceof Deno.errors.NotFound,
    );

    if (absent && (await unregistered(deps, repository, path))) {
      return;
    }

    throw refusal;
  }
}

// Whether the repository could be read and no longer lists this worktree.
async function unregistered(
  deps: GitDependencies,
  repository: string,
  path: string,
): Promise<boolean> {
  try {
    return !(await worktreeFolders(deps, repository)).includes(path);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return false;
  }
}

export function splitEntries(output: string): string[] {
  return output.split('\0').filter(Boolean);
}
