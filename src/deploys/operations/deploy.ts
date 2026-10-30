import { join } from '@std/path';
import {
  fail,
  type Failure,
  failWithDetails,
  type OperationResult,
  renameFailure,
  succeed,
} from '@/core/operation.ts';
import { exists, inspect, type Inspection, type InspectInput } from '@/deploys/checks.ts';
import { appendLine, type DeployResult, type StartedLine } from '@/deploys/record.ts';
import type { Git } from '@/infrastructure/git.ts';
import { stateDirectory } from '@/infrastructure/paths.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';

type DeployOutput = {
  environment: string;
  ref: string;
  commit: string;
  version: string;
  result: DeployResult;
  exitCode: number | null;
  // False when the final line could not be written, which changes nothing about the result.
  recorded: boolean;
};

type Prepared = Inspection & { commit: string; version: string; command: string[] };

const interruptions = { cancelled: 'operation_cancelled', timed_out: 'operation_timeout' };

function resultOf(outcome: ProcessOutcome): DeployResult {
  if (outcome.cancelled) {
    return 'cancelled';
  }

  if (outcome.timedOut) {
    return 'timed_out';
  }

  return processSucceeded(outcome) ? 'succeeded' : 'failed';
}

export function createDeploy({
  git,
  cleanupGit,
  runner,
  signal,
  trace,
}: {
  git: Git;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupGit: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const { report } = trace;

  // A script may lock the worktree, leave folders Git cannot empty or remove the worktree itself,
  // and an interrupted `git worktree add` leaves a folder Git no longer knows. Removing by path
  // leaves every other worktree of the repository alone, as a prune would not.
  async function removeWorktree(repository: string, path: string): Promise<boolean> {
    const remove = () => cleanupGit.removeWorktree(repository, path, { force: true, locked: true });

    if ((await remove()).success) {
      return true;
    }

    await runner.run({
      executable: '/bin/sh',
      argv: ['-c', 'chmod -R u+rwx "$0"', path],
      cwd: repository,
      env: { PATH: '/usr/bin:/bin' },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 60000,
      signal: new AbortController().signal,
    });

    await Deno.remove(path, { recursive: true }).catch(() => undefined);

    await remove();

    const left = await cleanupGit.worktrees(repository);

    return left.success && !left.data.includes(path) && !(await exists(path));
  }

  // Removes the worktree, and turns a removal that failed into part of the result.
  async function afterRemoval<T>(
    repository: string,
    worktree: string,
    result: OperationResult<T>,
  ): Promise<OperationResult<T>> {
    if (await removeWorktree(repository, worktree)) {
      return result;
    }

    report.cleanupComplete = false;
    report.worktree = worktree;

    return fail(...result.errors, 'cleanup_incomplete');
  }

  function runScript(input: InspectInput, prepared: Prepared, worktree: string) {
    const [target, ...rest] = prepared.command;

    return runner.run({
      executable: '/bin/sh',
      // The shell replaces itself with the target, which keeps the script's own shebang. The run
      // grants are compiled in, so a project's script could never be listed in them.
      argv: ['-c', 'exec "$0" "$@"', target, ...rest],
      cwd: join(worktree, prepared.folder),
      env: {
        ...Deno.env.toObject(),
        ...prepared.values,
        ACE_DEPLOY_ENV: input.environment,
        ACE_DEPLOY_REF: input.ref,
        ACE_DEPLOY_COMMIT: prepared.commit,
        ACE_DEPLOY_VERSION: prepared.version,
        ACE_PROJECT_ROOT: input.context.projectRoot,
      },
      stdin: 'closed',
      output: 'stream',
      timeoutMs: (prepared.timeoutSeconds as number) * 1000,
      signal,
      group: true,
    });
  }

  async function runRecorded(
    input: InspectInput,
    prepared: Prepared,
    directory: string,
    worktree: string,
  ): Promise<OperationResult<DeployOutput>> {
    const { environment, ref } = input;
    const { commit, version } = prepared;

    const line: StartedLine = {
      id: trace.invocationId,
      event: 'started',
      environment,
      ref,
      commit,
      version,
      startedAt: new Date().toISOString(),
    };

    try {
      await appendLine(directory, line);
    } catch {
      return fail('deploy_record_failed');
    }

    const outcome = await runScript(input, prepared, worktree);
    const result = outcome.success ? resultOf(outcome.data) : 'failed';
    const exitCode = outcome.success ? outcome.data.exitCode : null;
    const finishedAt = new Date().toISOString();

    report.childExitCode = exitCode;
    report.deploy = { environment, ref, commit, version, result, exitCode };

    let recorded = true;

    try {
      await appendLine(directory, { ...line, event: 'finished', finishedAt, result, exitCode });
    } catch {
      recorded = false;
    }

    if (result === 'succeeded') {
      return succeed({ environment, ref, commit, version, result, exitCode, recorded });
    }

    let failure: Failure;

    if (!outcome.success) {
      failure = outcome;
    } else if (result === 'failed') {
      failure = failWithDetails('deploy_failed', { stderr: '', exitCode });
    } else {
      failure = fail(interruptions[result]);
    }

    return recorded ? failure : { ...failure, errors: [...failure.errors, 'deploy_record_failed'] };
  }

  return operation<InspectInput, DeployOutput>('Deploys.Run', trace, async (input) => {
    const inspected = await inspect({ git, input, fetching: true });

    if (!inspected.success) {
      return inspected;
    }

    const { refusal, commit, version, command } = inspected.data;

    if (refusal) {
      return refusal;
    }

    if (!commit || !version || !command) {
      return fail('internal_error');
    }

    const prepared = { ...inspected.data, commit, version, command };
    const directory = stateDirectory(input.context.manifest.project.id);

    if (!directory) {
      return fail('deploy_state_unavailable');
    }

    const worktree = join(directory, 'worktrees', trace.invocationId);

    try {
      await Deno.mkdir(join(directory, 'worktrees'), { recursive: true });
    } catch {
      return fail('deploy_record_failed');
    }

    const added = await git.detachedWorktree(prepared.repository, worktree, commit);

    if (!added.success) {
      return afterRemoval(
        prepared.repository,
        worktree,
        added.errors[0] === 'git_failed' ? renameFailure(added, 'deploy_worktree_failed') : added,
      );
    }

    let result: OperationResult<DeployOutput> = fail('internal_error');

    try {
      result = await runRecorded(input, prepared, directory, worktree);
    } finally {
      result = await afterRemoval(prepared.repository, worktree, result);
    }

    return result;
  });
}
