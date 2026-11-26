import type { NoticeSink } from '@/core/notice.ts';
import { dirname, isAbsolute, join } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import { exists, shellStart } from '@/deploys/lib/checks.ts';
import { type Inspection, type InspectInput, Validate } from '@/deploys/operations/validate.ts';
import { type DeployResult, deployTagName, pushTagCommand } from '@/deploys/tags.ts';
import { type Git, tagTimeoutMs } from '@/infrastructure/git.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
  repairWorktreePermissions,
} from '@/infrastructure/process.ts';
import { cleanupMounts, remainingPaths } from '@/infrastructure/root-cleanup.ts';
import { removeDisposableFolder } from '@/stacks/lib/root-cleanup.ts';

export type DeployInput = InspectInput & {
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupGit: Git;
  // Built on a signal of its own: the tag is still pushed after the deploy was cancelled.
  tagGit: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  now: () => Date;
  // A line for the person at the terminal; nothing with --json.
  notice: NoticeSink;
};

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

// What the removal of the temporary folder left, and whether the helper that empties it finished.
type Cleanup = { remaining: string[]; helperComplete: boolean };

// What a deploy did beside its result, in the order it happened: the fields of a refusal.
type Notes = Record<string, unknown>;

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

/**
 * Deploys.Run: runs an environment's deploy script from a temporary worktree of the commit the ref
 * means, then records the outcome as a tag and removes the worktree.
 *
 * @returns The environment, the ref, its commit and version, the script's result and exit code,
 *   the tag that records it (null with `tags: off`), and under `cleanup` what removing the
 *   temporary folder left.
 * @error `deploy_environment_unknown`: the environment is not in ace.yaml.
 * @error `deploy_repository_missing`: the folder to deploy from is no Git checkout.
 * @error `deploy_tree_dirty`: the working tree has changes; they go in the details.
 * @error `deploy_fetch_failed`: origin could not be fetched or its tags read.
 * @error `deploy_ref_invalid`, `deploy_ref_unresolved`, `deploy_ref_ambiguous`: the ref names no
 *   single commit.
 * @error `deploy_branch_differs`: the local branch is not what origin has.
 * @error `deploy_tag_differs`: the tag points elsewhere on origin.
 * @error `deploy_commit_unpublished`: no branch or tag of origin reaches the commit.
 * @error `deploy_folder_missing` (`folder`), `deploy_script_missing` (`script`),
 *   `deploy_script_not_executable` (`script`): the commit does not hold what the deploy runs.
 * @error `deploy_environment_file_missing` (`file`), `deploy_environment_file_malformed` (`file`),
 *   `deploy_environment_file_unreadable` (`file`): an environment file cannot be used.
 * @error `deploy_environment_refused`, `deploy_environment_value_refused` (`variable`): a
 *   variable cannot be passed on to the script.
 * @error `deploy_temp_unavailable`: no temporary folder could be made or written.
 * @error `deploy_temp_not_executable` (`folder`): the temporary folder forbids running programs.
 * @error `deploy_worktree_failed`: Git could not make the worktree.
 * @error `deploy_failed`: the script exited with an error; its exit code goes in the details.
 * @error `operation_cancelled`, `operation_timeout`: the deploy was cancelled or ran out of time.
 * @error `deploy_tag_push_failed`, `deploy_tag_failed`: the outcome tag could not be recorded;
 *   added to the script's own failure when there is one.
 * @error `cleanup_incomplete`: the temporary folder could not be removed; added to whatever else
 *   was refused, with the fields `cleanupComplete`, `worktree` and `cleanupRemaining`.
 * @error A refusal once the script ran carries the fields `childExitCode` and `deploy` (what a
 *   success returns), then `tagPush` or `tagLocal` when the tag could not be recorded, then
 *   `cleanupRemaining` and `cleanupHelperComplete` as the removal of the folder left them.
 * @error What Git or the process runner refuses passes through.
 */
export const Deploy = operation({
  name: 'Deploys.Run',
  validate,

  async process(
    input: DeployInput,
    prepared: Prepared,
  ): Promise<DeployOutput & { cleanup: Cleanup }> {
    const { repository, commit, command } = prepared;
    const notes: Notes = {};
    const folder = await makeFolder();
    const worktree = join(folder, currentTrace().invocationId);

    try {
      await checkFolderRuns(input, command, folder);
      await addWorktree(input, repository, worktree, commit);
    } catch (error) {
      return removeThenFail(input, notes, repository, folder, error);
    }

    let output: DeployOutput;

    try {
      output = await runThenTag(input, notes, prepared, worktree);
    } catch (error) {
      return removeThenFail(input, notes, repository, folder, error);
    }

    const left = await removeFolder(input, notes, repository, folder);

    if (left) {
      throw new Rejection(['cleanup_incomplete'], { fields: { ...notes, ...left } });
    }

    return {
      ...output,
      cleanup: {
        remaining: notes.cleanupRemaining as string[],
        helperComplete: notes.cleanupHelperComplete as boolean,
      },
    };
  },
});

// Every check of the deploy, stopping at the first that fails.
async function validate(input: DeployInput): Promise<Prepared> {
  const inspection = await Validate.execute({ ...input, fetching: true });
  const { commit, version, command } = inspection;

  if (!commit || !version || !command) {
    throw new Error('Deploys.Run: the validation returned no commit, version or command');
  }

  return { ...inspection, commit, version, command };
}

// Run a step of the cleanup that may refuse: a refusal is what the step found, a defect is not.
async function refusalOf(step: () => Promise<unknown>): Promise<Rejection | null> {
  try {
    await step();

    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error;
  }
}

// The worktree sits in a folder made for this one deploy, which nothing else can name: removing
// by that path leaves every other worktree of the repository alone, as a prune would not, and
// every other folder of the temporary folder. A script may lock the worktree, leave folders that
// cannot be emptied or remove the worktree itself, and an interrupted `git worktree add` leaves
// a folder Git no longer knows.
async function removeOwnFolder(
  { cleanupGit, runner, context }: DeployInput,
  notes: Notes,
  repository: string,
  folder: string,
): Promise<boolean> {
  const worktree = join(folder, currentTrace().invocationId);

  const blocked = async () => {
    const mounts = await cleanupMounts(folder);

    if (mounts.length) {
      Object.assign(notes, { cleanupRemaining: mounts });
    }

    return mounts.length > 0;
  };

  if (await blocked()) {
    return false;
  }

  const remove = () =>
    refusalOf(() => cleanupGit.removeWorktree(repository, worktree, { force: true, locked: true }));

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
      await refusalOf(() => repairWorktreePermissions(runner, repository, folder));
    }
  }

  const remaining = await removeDisposableFolder({
    folder,
    project: context.composeProject,
    runner,
  });

  Object.assign(notes, { cleanupRemaining: remaining.remaining });
  Object.assign(notes, { cleanupHelperComplete: remaining.complete });
  // Removing an absent path also removes its own stale Git registration, without pruning
  // registrations belonging to other invocations.
  await remove();

  let registered: string[] | null = null;

  try {
    registered = await cleanupGit.worktrees(repository);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }
  }

  return (
    remaining.complete &&
    registered !== null &&
    !registered.includes(worktree) &&
    !(await exists(folder))
  );
}

// Removes the temporary folder, noting what the removal found. Null when it is gone; otherwise
// what was left, as the fields of the rejection that reports it.
async function removeFolder(
  input: DeployInput,
  notes: Notes,
  repository: string,
  folder: string,
): Promise<Record<string, unknown> | null> {
  if (await removeOwnFolder(input, notes, repository, folder)) {
    return null;
  }

  return {
    cleanupComplete: false,
    worktree: folder,
    cleanupRemaining: [
      ...new Set([
        ...((notes.cleanupRemaining as string[]) ?? []),
        ...(await remainingPaths(folder)),
      ]),
    ],
  };
}

// Removes the temporary folder before a rejection goes on, and adds a removal that failed to it.
// The notes go first in its fields, as they came first.
async function removeThenReject(
  input: DeployInput,
  notes: Notes,
  repository: string,
  folder: string,
  rejection: Rejection,
): Promise<never> {
  const left = await removeFolder(input, notes, repository, folder);

  if (!left) {
    throw new Rejection(rejection.errors, {
      fields: { ...notes, ...rejection.fields },
      details: rejection.details,
    });
  }

  throw new Rejection([...rejection.errors, 'cleanup_incomplete'], {
    fields: { ...notes, ...rejection.fields, ...left },
  });
}

// A defect still leaves no folder behind. It has no fields to carry what was done, so that goes
// to the report here, with what could not be removed.
async function removeThenFail(
  input: DeployInput,
  notes: Notes,
  repository: string,
  folder: string,
  error: unknown,
): Promise<never> {
  if (error instanceof Rejection) {
    return removeThenReject(input, notes, repository, folder, error);
  }

  const left = await removeFolder(input, notes, repository, folder);

  Object.assign(currentTrace().report, notes, left);

  throw error;
}

async function makeFolder(): Promise<string> {
  try {
    // Git lists worktrees by their real path, and a temporary folder is often behind a link.
    return await Deno.realPath(await Deno.makeTempDir({ prefix: 'ace-deploy-' }));
  } catch {
    return reject('deploy_temp_unavailable');
  }
}

// On a mount that forbids running programs a script stops at the shell's bare refusal, and a
// deploy that never started would be tagged as failed. A program found on PATH is not affected.
async function checkFolderRuns(
  { runner, signal }: DeployInput,
  [target]: string[],
  folder: string,
): Promise<void> {
  if (isAbsolute(target) || !target.includes('/')) {
    return;
  }

  const probe = join(folder, 'probe');

  try {
    await Deno.writeTextFile(probe, '#!/bin/sh\n', { mode: 0o700 });
  } catch {
    reject('deploy_temp_unavailable');
  }

  const running = runner.run({
    executable: '/bin/sh',
    argv: shellStart([probe]),
    cwd: folder,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 10000,
    signal,
  });

  const outcome = await running.finally(() => Deno.remove(probe).catch(() => undefined));

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (!processSucceeded(outcome)) {
    reject({ id: 'deploy_temp_not_executable', folder: dirname(folder) });
  }
}

async function addWorktree(
  { git }: DeployInput,
  repository: string,
  worktree: string,
  commit: string,
): Promise<void> {
  try {
    await git.detachedWorktree(repository, worktree, commit);
  } catch (error) {
    if (error instanceof Rejection && error.errors[0].id === 'git_failed') {
      throw new Rejection(['deploy_worktree_failed'], { details: error.details });
    }

    throw error;
  }
}

function runScript(input: DeployInput, prepared: Prepared, worktree: string) {
  const { runner, signal } = input;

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
async function pushTag(
  { tagGit, cleanupGit, notice }: DeployInput,
  notes: Notes,
  prepared: Prepared,
  tag: string,
): Promise<boolean> {
  const { repository, commit } = prepared;

  notice({ id: 'deploy_tag_pushing', tag });

  const refused = await refusalOf(() => tagGit.pushTag(repository, commit, tag));

  if (!refused) {
    return true;
  }

  const reason = pushStops[refused.errors[0].id];

  // Kept here so `ace deploys` still shows this deploy until the tag reaches origin.
  const recorded = await refusalOf(() => cleanupGit.recordPendingTag(repository, tag, commit));

  Object.assign(notes, {
    tagPush: {
      tag,
      command: pushTagCommand(repository, commit, tag),
      stderr: refused.details?.stderr ?? '',
      recorded: recorded === null,
      ...(reason ? { reason } : {}),
    },
  });

  return false;
}

// The outcome tag as the environment's `tags` asks; the identifier of a failure, or null.
async function recordTag(
  input: DeployInput,
  notes: Notes,
  prepared: Prepared,
  tag: string,
): Promise<string | null> {
  const mode = input.context.manifest.deploy[input.environment].tags;

  if (mode === 'push') {
    return (await pushTag(input, notes, prepared, tag)) ? null : 'deploy_tag_push_failed';
  }

  const refused = await refusalOf(() =>
    input.cleanupGit.createLocalTag(prepared.repository, tag, prepared.commit),
  );

  if (!refused) {
    return null;
  }

  Object.assign(notes, { tagLocal: { tag, stderr: refused.details?.stderr ?? '' } });

  return 'deploy_tag_failed';
}

async function runThenTag(
  input: DeployInput,
  notes: Notes,
  prepared: Prepared,
  worktree: string,
): Promise<DeployOutput> {
  const { environment, ref } = input;
  const { commit, version } = prepared;

  // A script that never starts has no result to tag.
  if (input.signal.aborted) {
    return reject('operation_cancelled');
  }

  const started = input.now();
  const outcome = await runScript(input, prepared, worktree);
  const result = resultOf(outcome);
  const { exitCode } = outcome;
  const tagged = input.context.manifest.deploy[environment].tags !== 'off';
  const tag = tagged ? deployTagName(environment, started, result) : null;
  const output = { environment, ref, commit, version, result, exitCode, tag };

  Object.assign(notes, { childExitCode: exitCode });
  Object.assign(notes, { deploy: output });

  const tagFailure = tag ? await recordTag(input, notes, prepared, tag) : null;
  const tagErrors = tagFailure ? [tagFailure] : [];

  if (result === 'failed') {
    throw new Rejection(['deploy_failed', ...tagErrors], {
      details: { stderr: '', exitCode, truncated: false },
    });
  }

  if (result !== 'succeeded') {
    return reject(interruptions[result], ...tagErrors);
  }

  return tagErrors.length ? reject(...tagErrors) : output;
}
