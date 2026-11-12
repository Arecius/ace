import { dirname, isAbsolute, join } from '@std/path';
import {
  fail,
  type Failure,
  failWithDetails,
  type OperationResult,
  renameFailure,
  succeed,
} from '@/core/operation.ts';
import {
  exists,
  inspect,
  type Inspection,
  type InspectInput,
  shellStart,
} from '@/deploys/checks.ts';
import { type DeployResult, deployTagName, pushTagCommand } from '@/deploys/tags.ts';
import { type Git, tagTimeoutMs } from '@/infrastructure/git.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';
import {
  cleanupMounts,
  removeDisposableFolder,
  remainingPaths,
} from '@/infrastructure/root-cleanup.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';

type DeployOutput = {
  environment: string;
  ref: string;
  commit: string;
  version: string;
  result: DeployResult;
  exitCode: number | null;
  // Null with `tags: off`.
  tag: string | null;
};

type Prepared = Inspection & { commit: string; version: string; command: string[] };

const interruptions = { cancelled: 'operation_cancelled', timed_out: 'operation_timeout' };

// What stopped a push Git never finished, so it left no words of its own.
const pushStops: Record<string, string> = {
  operation_cancelled: 'The push was abandoned at the second cancel.',
  operation_timeout: `The push hit its deadline of ${tagTimeoutMs / 1000} seconds.`,
};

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
  tagGit,
  runner,
  signal,
  trace,
  now,
  notice,
}: {
  git: Git;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupGit: Git;
  // Built on a signal of its own: the tag is still pushed after the deploy was cancelled.
  tagGit: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
  now: () => Date;
  // A line for the person at the terminal; nothing with --json.
  notice: (line: string) => void;
}) {
  const { report } = trace;
  let cleanupProject = trace.invocationId;

  // The worktree sits in a folder made for this one deploy, which nothing else can name: removing
  // by that path leaves every other worktree of the repository alone, as a prune would not, and
  // every other folder of the temporary folder. A script may lock the worktree, leave folders that
  // cannot be emptied or remove the worktree itself, and an interrupted `git worktree add` leaves
  // a folder Git no longer knows.
  async function removeOwnFolder(repository: string, folder: string): Promise<boolean> {
    const worktree = join(folder, trace.invocationId);

    const blocked = async () => {
      const mounts = await cleanupMounts(folder);

      if (mounts.length) {
        report.cleanupRemaining = mounts;
      }

      return mounts.length > 0;
    };

    if (await blocked()) {
      return false;
    }

    const remove = () =>
      cleanupGit.removeWorktree(repository, worktree, { force: true, locked: true });

    await remove();

    if (await blocked()) {
      return false;
    }

    try {
      await Deno.remove(folder, { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        if (await blocked()) {
          return false;
        }

        // Keep the host-only repair for folders owned by the invoking user. Root-owned
        // directories refuse chmod and fall through to the bounded container helper.
        await runner.run({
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
    }

    const remaining = await removeDisposableFolder({ folder, project: cleanupProject, runner });
    report.cleanupRemaining = remaining.remaining;
    report.cleanupHelperComplete = remaining.complete;
    // Removing an absent path also removes its own stale Git registration, without pruning
    // registrations belonging to other invocations.
    await remove();

    const left = await cleanupGit.worktrees(repository);

    return (
      remaining.complete && left.success && !left.data.includes(worktree) && !(await exists(folder))
    );
  }

  // Removes the temporary folder, and turns a removal that failed into part of the result.
  async function afterRemoval<T>(
    repository: string,
    folder: string,
    result: OperationResult<T>,
  ): Promise<OperationResult<T>> {
    if (await removeOwnFolder(repository, folder)) {
      return result;
    }

    report.cleanupComplete = false;
    report.worktree = folder;
    report.cleanupRemaining = [
      ...new Set([
        ...((report.cleanupRemaining as string[]) ?? []),
        ...(await remainingPaths(folder)),
      ]),
    ];

    return fail(...result.errors, 'cleanup_incomplete');
  }

  async function makeFolder(): Promise<OperationResult<string>> {
    try {
      // Git lists worktrees by their real path, and a temporary folder is often behind a link.
      return succeed(await Deno.realPath(await Deno.makeTempDir({ prefix: 'ace-deploy-' })));
    } catch {
      return fail('deploy_temp_unavailable');
    }
  }

  // On a mount that forbids running programs a script stops at the shell's bare refusal, and a
  // deploy that never started would be tagged as failed. A program found on PATH is not affected.
  async function checkFolderRuns(
    [target]: string[],
    folder: string,
  ): Promise<OperationResult<void>> {
    if (isAbsolute(target) || !target.includes('/')) {
      return succeed(undefined);
    }

    const probe = join(folder, 'probe');

    try {
      await Deno.writeTextFile(probe, '#!/bin/sh\n', { mode: 0o700 });
    } catch {
      return fail('deploy_temp_unavailable');
    }

    const ran = await runner.run({
      executable: '/bin/sh',
      argv: shellStart([probe]),
      cwd: folder,
      env: { PATH: '/usr/bin:/bin' },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal,
    });

    await Deno.remove(probe).catch(() => undefined);

    if (!ran.success) {
      return ran;
    }

    if (ran.data.cancelled) {
      return fail('operation_cancelled');
    }

    return processSucceeded(ran.data)
      ? succeed(undefined)
      : fail(`deploy_temp_not_executable:${dirname(folder)}`);
  }

  function runScript(input: InspectInput, prepared: Prepared, worktree: string) {
    return runner.run({
      executable: '/bin/sh',
      argv: shellStart(prepared.command),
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

  // Pushed from the primary repository, so no local tag is ever made. The deploy happened whatever
  // comes of this, so a failure here only adds to the result.
  async function pushTag(prepared: Prepared, tag: string): Promise<boolean> {
    const { repository, commit } = prepared;

    notice(`Pushing the deploy tag ${tag} to origin; approve the SSH key if your agent asks.`);

    const pushed = await tagGit.pushTag(repository, commit, tag);

    if (pushed.success) {
      return true;
    }

    const reason = pushStops[pushed.errors[0]];
    // Kept here so `ace deploys` still shows this deploy until the tag reaches origin.
    const recorded = await cleanupGit.recordPendingTag(repository, tag, commit);

    report.tagPush = {
      tag,
      command: pushTagCommand(repository, commit, tag),
      stderr: pushed.details?.stderr ?? '',
      recorded: recorded.success,
      ...(reason ? { reason } : {}),
    };

    return false;
  }

  // The outcome tag as the environment's `tags` asks; the identifier of a failure, or null.
  async function recordTag(
    input: InspectInput,
    prepared: Prepared,
    tag: string,
  ): Promise<string | null> {
    const mode = input.context.manifest.deploy[input.environment].tags;

    if (mode === 'push') {
      return (await pushTag(prepared, tag)) ? null : 'deploy_tag_push_failed';
    }

    const created = await cleanupGit.createLocalTag(prepared.repository, tag, prepared.commit);

    if (created.success) {
      return null;
    }

    report.tagLocal = { tag, stderr: created.details?.stderr ?? '' };

    return 'deploy_tag_failed';
  }

  async function runThenTag(
    input: InspectInput,
    prepared: Prepared,
    worktree: string,
  ): Promise<OperationResult<DeployOutput>> {
    const { environment, ref } = input;
    const { commit, version } = prepared;

    // A script that never starts has no result to tag.
    if (signal.aborted) {
      return fail('operation_cancelled');
    }

    const started = now();
    const outcome = await runScript(input, prepared, worktree);

    if (!outcome.success) {
      return outcome;
    }

    const result = resultOf(outcome.data);
    const { exitCode } = outcome.data;
    const tagged = input.context.manifest.deploy[environment].tags !== 'off';
    const tag = tagged ? deployTagName(environment, started, result) : null;
    const output = { environment, ref, commit, version, result, exitCode, tag };

    report.childExitCode = exitCode;
    report.deploy = output;

    const tagFailure = tag ? await recordTag(input, prepared, tag) : null;

    if (result === 'succeeded') {
      return tagFailure ? fail(tagFailure) : succeed(output);
    }

    const failure: Failure =
      result === 'failed'
        ? failWithDetails('deploy_failed', { stderr: '', exitCode })
        : fail(interruptions[result]);

    return tagFailure ? { ...failure, errors: [...failure.errors, tagFailure] } : failure;
  }

  return operation<InspectInput, DeployOutput>('Deploys.Run', trace, async (input) => {
    cleanupProject = input.context.composeProject;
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
    const { repository } = prepared;
    const folder = await makeFolder();

    if (!folder.success) {
      return folder;
    }

    const runnable = await checkFolderRuns(command, folder.data);

    if (!runnable.success) {
      return afterRemoval(repository, folder.data, runnable);
    }

    const worktree = join(folder.data, trace.invocationId);
    const added = await git.detachedWorktree(repository, worktree, commit);

    if (!added.success) {
      return afterRemoval(
        repository,
        folder.data,
        added.errors[0] === 'git_failed' ? renameFailure(added, 'deploy_worktree_failed') : added,
      );
    }

    let result: OperationResult<DeployOutput> = fail('internal_error');

    try {
      result = await runThenTag(input, prepared, worktree);
    } finally {
      result = await afterRemoval(repository, folder.data, result);
    }

    return result;
  });
}
