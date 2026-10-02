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

export function createGit({ runner, signal }: GitDependencies) {
  async function run(cwd: string, argv: string[]): Promise<OperationResult<ProcessOutcome>> {
    const result = await runner.run({
      executable: 'git',
      argv,
      cwd,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal,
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

  async function execute(cwd: string, argv: string[]): Promise<OperationResult<string>> {
    const result = await run(cwd, argv);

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

  // Git refuses a worktree with modified or untracked files unless force is passed explicitly.
  async function removeWorktree(
    repository: string,
    path: string,
    { force = false }: { force?: boolean } = {},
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

  return { worktree, clone, worktrees, removeWorktree, status, currentBranch, unpublishedCommits };
}
