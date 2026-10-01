import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { dirname, isAbsolute, join, resolve } from '@std/path';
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

function escapeGitIgnoreLiteral(path: string): string {
  const metacharactersEscaped = path
    .replaceAll('\\', '\\\\')
    .replaceAll('*', '\\*')
    .replaceAll('?', '\\?')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');

  const leadingMarkerEscaped = metacharactersEscaped.replace(/^([#!])/, '\\$1');

  return leadingMarkerEscaped.replace(/ +$/, (spaces) => '\\ '.repeat(spaces.length));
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

    return processSucceeded(result.data) ? succeed(result.data.stdout.trim()) : fail('git_failed');
  }

  async function probe(cwd: string, argv: string[]): Promise<OperationResult<string | null>> {
    const result = await run(cwd, [...argv.slice(0, -1), '--quiet', ...argv.slice(-1)]);

    if (!result.success) {
      return result;
    }

    if (processSucceeded(result.data)) {
      return succeed(result.data.stdout.trim());
    }

    return result.data.exitCode === 1 && !result.data.signal ? succeed(null) : fail('git_failed');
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
      return branchValid.errors[0] === 'git_failed' ? fail('branch_invalid') : branchValid;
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
      return base.errors[0] === 'git_failed' ? fail('base_ref_unresolved') : base;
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
      return added.errors[0] === 'git_failed' ? fail('branch_in_use') : added;
    }

    return succeed({
      primaryPath,
      workspacePath,
      branch,
      baseCommit: base.data,
    });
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

    return cloned.errors[0] === 'git_failed' ? fail('source_missing') : cloned;
  }

  async function enableWorktreeConfig(cwd: string): Promise<OperationResult<void>> {
    const common = await execute(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);

    if (!common.success) {
      return common;
    }

    const config = join(common.data, 'config');
    const staged = `${config}.lock`;
    let locked = false;

    try {
      const file = await Deno.open(staged, { createNew: true, write: true, mode: 0o600 });
      locked = true;
      file.close();
      await Deno.copyFile(config, staged);

      const enabled = await run(cwd, [
        'config',
        '--file',
        staged,
        '--bool',
        '--get',
        'extensions.worktreeConfig',
      ]);

      if (!enabled.success) {
        return enabled;
      }

      if (enabled.data.exitCode === 0 && enabled.data.stdout.trim() === 'true') {
        return succeed(undefined);
      }

      if (enabled.data.exitCode !== 0 && enabled.data.exitCode !== 1) {
        return fail('git_failed');
      }

      // These values applied only to the main checkout before the extension. Stage
      // their new scope before atomically enabling it in the shared configuration.
      for (const key of ['core.bare', 'core.worktree']) {
        const value = await run(cwd, ['config', '--file', staged, '--get', key]);

        if (!value.success) {
          return value;
        }

        if (value.data.exitCode !== 1 && !processSucceeded(value.data)) {
          return fail('git_failed');
        }

        if (processSucceeded(value.data)) {
          const moved = await execute(cwd, [
            'config',
            '--file',
            join(common.data, 'config.worktree'),
            key,
            value.data.stdout.trim(),
          ]);

          if (!moved.success) {
            return moved;
          }

          const removed = await execute(cwd, ['config', '--file', staged, '--unset-all', key]);

          if (!removed.success) {
            return removed;
          }
        }
      }

      const enabledConfig = await execute(cwd, [
        'config',
        '--file',
        staged,
        'extensions.worktreeConfig',
        'true',
      ]);

      if (!enabledConfig.success) {
        return enabledConfig;
      }

      if (signal.aborted) {
        return fail('operation_cancelled');
      }

      await Deno.rename(staged, config);
      locked = false;

      return succeed(undefined);
    } catch (error) {
      return fail(error instanceof Deno.errors.AlreadyExists ? 'operation_busy' : 'git_failed');
    } finally {
      if (locked) {
        await Deno.remove(staged);
      }
    }
  }

  async function exclude(cwd: string, path: string): Promise<OperationResult<void>> {
    if (!path || /[\r\n\0]/.test(path) || isAbsolute(path) || path.split('/').includes('..')) {
      return fail('source_path_invalid');
    }

    const configured = await configureWorktreeExcludes(cwd);

    if (!configured.success) {
      return configured;
    }

    const { excludePath, inherited } = configured.data;
    let file: Deno.FsFile | undefined;

    try {
      const before = await Deno.lstat(excludePath).catch((error) => {
        if (error instanceof Deno.errors.NotFound) {
          return null;
        }

        throw error;
      });

      if (before && (!before.isFile || before.nlink !== 1)) {
        return fail('source_path_invalid');
      }

      file = await Deno.open(excludePath, {
        read: true,
        append: true,
        createNew: !before,
        mode: 0o600,
      });

      const opened = await file.stat();
      const current = await Deno.lstat(excludePath);

      if (
        !current.isFile ||
        current.nlink !== 1 ||
        current.dev !== opened.dev ||
        current.ino !== opened.ino ||
        (before && (before.dev !== opened.dev || before.ino !== opened.ino))
      ) {
        return fail('source_path_invalid');
      }

      const decoder = new TextDecoder();
      const buffer = new Uint8Array(65536);
      let existing = '';
      let bytes = await file.read(buffer);

      while (bytes !== null) {
        existing += decoder.decode(buffer.subarray(0, bytes), { stream: true });
        bytes = await file.read(buffer);
      }

      existing += decoder.decode();
      let addition = before ? '' : inherited;
      const pattern = `/${escapeGitIgnoreLiteral(path)}`;
      const content = existing + addition;

      if (!content.split('\n').includes(pattern)) {
        addition += `${content && !content.endsWith('\n') ? '\n' : ''}${pattern}\n`;
      }

      const encoded = new TextEncoder().encode(addition);
      let offset = 0;

      while (offset < encoded.length) {
        if (signal.aborted) {
          return fail('operation_cancelled');
        }

        offset += await file.write(encoded.subarray(offset));
      }

      const saved = await execute(cwd, ['config', '--worktree', 'core.excludesFile', excludePath]);

      return saved.success ? succeed(undefined) : saved;
    } catch (error) {
      return fail(
        error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
          ? 'permission_required'
          : 'source_path_invalid',
      );
    } finally {
      file?.close();
    }
  }

  async function configureWorktreeExcludes(
    cwd: string,
  ): Promise<OperationResult<{ excludePath: string; inherited: string }>> {
    const enabled = await enableWorktreeConfig(cwd);

    if (!enabled.success) {
      return enabled;
    }

    const gitDirectory = await execute(cwd, ['rev-parse', '--absolute-git-dir']);

    if (!gitDirectory.success) {
      return gitDirectory;
    }

    const excludePath = join(gitDirectory.data, 'ace-exclude');
    const configured = await run(cwd, ['config', '--path', '--get', 'core.excludesFile']);

    if (!configured.success) {
      return configured;
    }

    if (processSucceeded(configured.data)) {
      const path = configured.data.stdout.trim();
      const configuredPath = isAbsolute(path) ? path : resolve(cwd, path);

      if (configuredPath !== excludePath) {
        try {
          const inherited = await Deno.readTextFile(configuredPath).catch((error) => {
            if (error instanceof Deno.errors.NotFound) {
              return '';
            }

            throw error;
          });

          return succeed({ excludePath, inherited });
        } catch {
          return fail('permission_required');
        }
      }
    } else if (configured.data.exitCode !== 1 || configured.data.signal) {
      return fail('git_failed');
    }

    return succeed({ excludePath, inherited: '' });
  }

  async function primary(primaryPath: string): Promise<OperationResult<GitRepository>> {
    const topLevel = await execute(primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--show-toplevel',
    ]);

    const branch = await execute(primaryPath, ['-C', primaryPath, 'branch', '--show-current']);

    const commit = await execute(primaryPath, [
      '-C',
      primaryPath,
      'rev-parse',
      '--verify',
      'HEAD^{commit}',
    ]);

    if (!topLevel.success || topLevel.data !== primaryPath) {
      return fail('source_missing');
    }

    if (!branch.success || !commit.success) {
      return fail('base_ref_unresolved');
    }

    return succeed({
      primaryPath,
      workspacePath: primaryPath,
      branch: branch.data,
      baseCommit: commit.data,
    });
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

  return { worktree, clone, exclude, primary, removeWorktree };
}
