import {
  fail,
  type Failure,
  type OperationResult,
  renameFailure,
  succeed,
  toolFailure,
} from '@/core/operation.ts';
import { dirname, isAbsolute, normalize } from '@std/path';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from './process.ts';

export type GitRepository = {
  primaryPath: string;
  workspacePath: string;
  branch: string;
  baseCommit: string;
};

type GitDependencies = {
  runner: ProcessRunner;
  signal: AbortSignal;
};

// A fetch or a full checkout can take far longer than a look at the repository.
const slowGitTimeoutMs = 600000;

// A refusal by git itself takes the caller's identifier and keeps git's own message; anything else
// (a permission refusal, a spawn failure) keeps its own identifier.
function refine(failure: Failure, error: string): Failure {
  return failure.errors[0] === 'git_failed' ? renameFailure(failure, error) : failure;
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

export type Git = ReturnType<typeof createGit>;

export function createGit({ runner, signal }: GitDependencies) {
  async function run(
    cwd: string,
    argv: string[],
    timeoutMs = 30000,
    group = false,
  ): Promise<OperationResult<ProcessOutcome>> {
    const result = await runner.run({
      executable: 'git',
      argv,
      cwd,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs,
      signal,
      group,
    });

    if (!result.success) {
      return result;
    }

    if (result.data.cancelled) {
      return fail('operation_cancelled');
    }

    if (result.data.timedOut) {
      return fail('operation_timeout');
    }

    return result;
  }

  async function execute(
    cwd: string,
    argv: string[],
    timeoutMs?: number,
    group?: boolean,
  ): Promise<OperationResult<string>> {
    const result = await run(cwd, argv, timeoutMs, group);

    if (!result.success) {
      return result;
    }

    return processSucceeded(result.data)
      ? succeed(result.data.stdout.trim())
      : toolFailure('git', 'git_failed', result.data);
  }

  async function probe(cwd: string, argv: string[]): Promise<OperationResult<string | null>> {
    const result = await run(cwd, [...argv.slice(0, -1), '--quiet', ...argv.slice(-1)]);

    if (!result.success) {
      return result;
    }

    if (processSucceeded(result.data)) {
      return succeed(result.data.stdout.trim());
    }

    return result.data.exitCode === 1 && !result.data.signal
      ? succeed(null)
      : toolFailure('git', 'git_failed', result.data);
  }

  async function worktree({
    primaryPath,
    workspacePath,
    branch,
    baseRef,
  }: {
    primaryPath: string;
    workspacePath: string;
    branch: string;
    baseRef: string;
  }): Promise<OperationResult<GitRepository>> {
    if (
      !branch ||
      branch.startsWith('-') ||
      branch.includes('\0') ||
      baseRef.startsWith('-') ||
      baseRef.includes('\0')
    ) {
      return fail('branch_invalid');
    }

    const branchValid = await execute(primaryPath, ['check-ref-format', '--branch', branch]);

    if (!branchValid.success) {
      return refine(branchValid, 'branch_invalid');
    }

    const topLevel = await execute(primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--show-toplevel',
    ]);

    if (!topLevel.success || topLevel.data !== primaryPath) {
      return topLevel.success ? fail('source_missing') : topLevel;
    }

    const localBranch = await probe(primaryPath, [
      '-C',
      primaryPath,
      'show-ref',
      '--verify',
      `refs/heads/${branch}`,
    ]);

    if (!localBranch.success) {
      return localBranch;
    }

    const remoteBranch = await probe(primaryPath, [
      '-C',
      primaryPath,
      'show-ref',
      '--verify',
      `refs/remotes/origin/${branch}`,
    ]);

    if (!remoteBranch.success) {
      return remoteBranch;
    }

    const localExists = localBranch.data !== null;
    const remoteExists = remoteBranch.data !== null;
    let selectedBase = baseRef;

    if (!localExists && !remoteExists && !selectedBase) {
      const remoteHead = await probe(primaryPath, [
        '-C',
        primaryPath,
        'symbolic-ref',
        'refs/remotes/origin/HEAD',
      ]);

      if (!remoteHead.success) {
        return remoteHead;
      }

      if (remoteHead.data === null) {
        return fail('base_ref_unresolved');
      }

      selectedBase = remoteHead.data;
    }

    let baseTarget = selectedBase;

    if (localExists) {
      baseTarget = branch;
    } else if (remoteExists) {
      baseTarget = `origin/${branch}`;
    }

    const base = await execute(primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--verify',
      `${baseTarget}^{commit}`,
    ]);

    if (!base.success) {
      return refine(base, 'base_ref_unresolved');
    }

    // A folder deleted by hand leaves its worktree registered, which makes Git refuse the path;
    // pruning only forgets worktrees whose folder is gone.
    if (await missingOrEmpty(workspacePath)) {
      const pruned = await execute(primaryPath, ['-C', primaryPath, 'worktree', 'prune']);

      if (!pruned.success) {
        return pruned;
      }
    }

    let args = ['-C', primaryPath, 'worktree', 'add', '-b', branch, workspacePath, base.data];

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

    const added = await execute(primaryPath, args);

    if (!added.success) {
      const stderr = added.details?.stderr ?? '';

      if (/already exists/i.test(stderr)) {
        return refine(added, 'workspace_path_exists');
      }

      // Only a branch that is checked out in another worktree is `branch_in_use`; any other
      // refusal stays Git's own `git_failed` with its message.
      return /already (checked out|used by worktree)/i.test(stderr)
        ? refine(added, 'branch_in_use')
        : added;
    }

    return succeed({
      primaryPath,
      workspacePath,
      branch,
      baseCommit: base.data,
    });
  }

  // The folders of every worktree registered to a repository, its own checkout included.
  async function worktrees(primaryPath: string): Promise<OperationResult<string[]>> {
    const listed = await run(primaryPath, [
      '-C',
      primaryPath,
      'worktree',
      'list',
      '--porcelain',
      '-z',
    ]);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return toolFailure('git', 'git_failed', listed.data);
    }

    return succeed(
      listed.data.stdout
        .split('\0')
        .filter((field) => field.startsWith('worktree '))
        .map((field) => field.slice('worktree '.length)),
    );
  }

  async function clone({
    remote,
    destination,
  }: {
    remote: string;
    destination: string;
  }): Promise<OperationResult<void>> {
    if (!remote || remote.includes('\0')) {
      return fail('source_missing');
    }

    const cloned = await execute(dirname(destination), ['clone', '--', remote, destination]);

    if (cloned.success) {
      return succeed(undefined);
    }

    return refine(cloned, 'source_missing');
  }

  // Git refuses a worktree with modified or untracked files unless force is passed explicitly, and
  // a locked one unless it is passed twice.
  async function removeWorktree(
    repository: string,
    path: string,
    { force = false, locked = false }: { force?: boolean; locked?: boolean } = {},
  ): Promise<OperationResult<void>> {
    if (!isAbsolute(repository) || !isAbsolute(path)) {
      return fail('repository_path_invalid');
    }

    const removed = await execute(repository, [
      '-C',
      repository,
      'worktree',
      'remove',
      ...(force ? ['--force'] : []),
      ...(locked ? ['--force'] : []),
      path,
    ]);

    return removed.success ? succeed(undefined) : removed;
  }

  // Uncommitted or untracked changes in a checkout, one `XY path` entry each (git's short status
  // format), except untracked files whose path is exactly one of `ignore` (relative to the
  // checkout, such as copied env files). The output is read raw and NUL-separated: a trimmed
  // listing loses the leading space of ` M path`, and `--porcelain` text quotes odd paths.
  async function status(
    path: string,
    { ignore = [] }: { ignore?: string[] } = {},
  ): Promise<OperationResult<string[]>> {
    const listed = await run(path, [
      '-C',
      path,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    ]);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return toolFailure('git', 'git_failed', listed.data);
    }

    const tokens = listed.data.stdout.split('\0').filter(Boolean);
    const entries: string[] = [];

    for (let index = 0; index < tokens.length; index += 1) {
      const entry = tokens[index];

      entries.push(entry);

      // A rename or copy is followed by the path it came from, which has no status of its own.
      if (/[RC]/.test(entry.slice(0, 2))) {
        index += 1;
      }
    }

    const copies = ignore.map((file) => normalize(file));

    return succeed(
      entries.filter((entry) => !(entry.startsWith('?? ') && copies.includes(entry.slice(3)))),
    );
  }

  // The branch a checkout is on; empty when HEAD is detached.
  function currentBranch(path: string): Promise<OperationResult<string>> {
    return execute(path, ['-C', path, 'branch', '--show-current']);
  }

  // Commits of the checked-out branch that no other branch, local or remote, contains.
  async function unpublishedCommits(path: string): Promise<OperationResult<number>> {
    const branch = await execute(path, ['-C', path, 'branch', '--show-current']);

    if (!branch.success) {
      return branch;
    }

    const counted = await execute(path, [
      '-C',
      path,
      'rev-list',
      '--count',
      'HEAD',
      '--not',
      ...(branch.data ? [`--exclude=${branch.data}`] : []),
      '--branches',
      '--remotes',
    ]);

    return counted.success ? succeed(Number(counted.data)) : counted;
  }

  // The top of the checkout holding a folder; null when the folder is in no Git repository.
  async function checkoutTop(path: string): Promise<OperationResult<string | null>> {
    const listed = await run(path, ['-C', path, 'rev-parse', '--show-toplevel']);

    if (!listed.success) {
      return listed;
    }

    return succeed(processSucceeded(listed.data) ? listed.data.stdout.trim() : null);
  }

  // Pruning drops the tracking refs of branches origin deleted, so they stop counting as published.
  function fetchOrigin(path: string): Promise<OperationResult<string>> {
    return execute(path, ['-C', path, 'fetch', '--prune', 'origin'], slowGitTimeoutMs);
  }

  // Each tag of `origin` with the commit it holds. An annotated tag is listed twice, the peeled
  // `^{}` line right after its own, so the commit is what stays.
  async function originTags(path: string): Promise<OperationResult<Map<string, string>>> {
    const listed = await execute(
      path,
      ['-C', path, 'ls-remote', '--tags', 'origin'],
      slowGitTimeoutMs,
    );

    if (!listed.success) {
      return listed;
    }

    const lines = listed.data.split('\n').filter(Boolean);

    return succeed(
      new Map(
        lines.map((line) => {
          const [commit, name] = line.split('\t');

          return [name.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''), commit];
        }),
      ),
    );
  }

  async function refFormatValid(path: string, ref: string): Promise<OperationResult<boolean>> {
    const checked = await run(path, ['-C', path, 'check-ref-format', '--allow-onelevel', ref]);

    return checked.success ? succeed(processSucceeded(checked.data)) : checked;
  }

  async function refExists(path: string, ref: string): Promise<OperationResult<boolean>> {
    const found = await probe(path, ['-C', path, 'show-ref', '--verify', ref]);

    return found.success ? succeed(found.data !== null) : found;
  }

  // The full sha a revision names; null when it names no commit.
  async function commitOf(path: string, revision: string): Promise<OperationResult<string | null>> {
    const checked = await run(path, [
      '-C',
      path,
      'rev-parse',
      '--verify',
      '--quiet',
      `${revision}^{commit}`,
    ]);

    if (!checked.success) {
      return checked;
    }

    return succeed(processSucceeded(checked.data) ? checked.data.stdout.trim() : null);
  }

  // Whether `origin` has this branch as of the last fetch. The symbolic origin/HEAD only points at
  // one, and a name that merely starts with this one is another branch.
  async function branchOnOrigin(path: string, branch: string): Promise<OperationResult<boolean>> {
    const name = `refs/remotes/origin/${branch}`;

    const listed = await execute(path, [
      '-C',
      path,
      'for-each-ref',
      '--format=%(refname) %(symref)',
      name,
    ]);

    if (!listed.success) {
      return listed;
    }

    return succeed(listed.data.split('\n').some((line) => line.trim() === name));
  }

  async function containedBy(
    path: string,
    commit: string,
    prefix: string,
  ): Promise<OperationResult<boolean>> {
    const listed = await execute(path, [
      '-C',
      path,
      'for-each-ref',
      '--count=1',
      `--contains=${commit}`,
      prefix,
    ]);

    return listed.success ? succeed(listed.data !== '') : listed;
  }

  // Whether a branch of `origin` contains the commit, as of the last fetch.
  function onOrigin(path: string, commit: string): Promise<OperationResult<boolean>> {
    return containedBy(path, commit, 'refs/remotes/origin/');
  }

  function onLocalTag(path: string, commit: string): Promise<OperationResult<boolean>> {
    return containedBy(path, commit, 'refs/tags/');
  }

  // Whether one of these commits has this one in its history. A tag of origin that was never
  // fetched has no local objects, and is skipped rather than an error.
  async function reachableFrom(
    path: string,
    commit: string,
    commits: string[],
  ): Promise<OperationResult<boolean>> {
    const counted = await execute(path, [
      '-C',
      path,
      'rev-list',
      '--count',
      '--ignore-missing',
      commit,
      '--not',
      ...new Set(commits),
    ]);

    return counted.success ? succeed(counted.data === '0') : counted;
  }

  function describe(path: string, commit: string): Promise<OperationResult<string>> {
    return execute(path, ['-C', path, 'describe', '--tags', '--always', commit]);
  }

  // The mode of a file at a commit (`100755`), or null when the commit has no such file.
  async function fileMode(
    path: string,
    commit: string,
    file: string,
  ): Promise<OperationResult<string | null>> {
    const listed = await execute(path, ['-C', path, 'ls-tree', commit, '--', file]);

    if (!listed.success) {
      return listed;
    }

    const [mode, type] = listed.data.split(/\s+/);

    return succeed(type === 'blob' ? mode : null);
  }

  // Whether a commit has a folder, or a link standing for one.
  async function folderExists(
    path: string,
    commit: string,
    folder: string,
  ): Promise<OperationResult<boolean>> {
    const listed = await execute(path, ['-C', path, 'ls-tree', commit, '--', folder]);

    if (!listed.success) {
      return listed;
    }

    const [mode, type] = listed.data.split(/\s+/);

    return succeed(type === 'tree' || mode === '120000');
  }

  // `worktree add` checks out in a child process, which would outlive it and go on writing the
  // folder; its own process group ends them together.
  async function detachedWorktree(
    primaryPath: string,
    path: string,
    commit: string,
  ): Promise<OperationResult<void>> {
    const added = await execute(
      primaryPath,
      ['-C', primaryPath, 'worktree', 'add', '--detach', path, commit],
      slowGitTimeoutMs,
      true,
    );

    return added.success ? succeed(undefined) : added;
  }

  return {
    worktree,
    clone,
    worktrees,
    removeWorktree,
    status,
    currentBranch,
    unpublishedCommits,
    checkoutTop,
    fetchOrigin,
    originTags,
    refFormatValid,
    refExists,
    branchOnOrigin,
    commitOf,
    onOrigin,
    onLocalTag,
    reachableFrom,
    describe,
    fileMode,
    folderExists,
    detachedWorktree,
  };
}
