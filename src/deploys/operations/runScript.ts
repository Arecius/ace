import { join } from '@std/path';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection, type RejectionError } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import { shellStart } from '@/deploys/lib/checks.ts';
import type { Inspection } from '@/deploys/operations/checkCommit.ts';
import { RecordTag } from '@/deploys/operations/recordTag.ts';
import { type DeployResult, deployTagName } from '@/deploys/lib/tags.ts';
import type { Git } from '@/infrastructure/git.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

// What the validation found, with what a deploy cannot start without.
export type Prepared = Inspection & { commit: string; version: string; command: string[] };

export type DeployOutput = {
  environment: string;
  ref: string;
  commit: string;
  version: string;
  result: DeployResult;
  exitCode: number | null;
  // Null with `tags: off`.
  tag: string | null;
};

type RunScriptInput = {
  runner: ProcessRunner;
  signal: AbortSignal;
  now: () => Date;
  // Built on a signal of its own: the tag is still pushed after the deploy was cancelled.
  tagGit: Git;
  // Built on a signal the caller never aborts.
  cleanupGit: Git;
  notice: NoticeSink;
  context: ResolveOutput;
  environment: string;
  ref: string;
  prepared: Prepared;
  // The worktree of the commit, where the script runs from.
  worktree: string;
};

/**
 * Deploys.RunScript: runs the environment's deploy script in the worktree and records its outcome
 * as a tag, as the environment's `tags` asks.
 *
 * @returns The environment, the ref, its commit and version, the script's result and exit code,
 *   and the tag that records it (null with `tags: off`).
 * @error `deploy_failed`: the script exited with an error; its exit code goes in the details.
 * @error `operation_cancelled`, `operation_timeout`: the deploy was cancelled, before the script
 *   started or while it ran, or ran out of time.
 * @error `deploy_tag_push_failed`, `deploy_tag_failed`: those of `Deploys.RecordTag`, added to the
 *   script's own failure when there is one.
 * @error A refusal once the script ran carries the fields `childExitCode` and `deploy` (what a
 *   success returns), then `tagPush` or `tagLocal` when the tag could not be recorded.
 * @error What the process runner refuses passes through.
 */
export const RunScript = operation({
  name: 'Deploys.RunScript',

  process,
});

async function process(input: RunScriptInput): Promise<DeployOutput> {
  const { environment, ref, prepared } = input;
  const interruptions = { cancelled: 'operation_cancelled', timed_out: 'operation_timeout' };
  const { commit, version } = prepared;

  // A script that never starts has no result to tag.
  if (input.signal.aborted) {
    return reject('operation_cancelled');
  }

  const started = input.now();
  const outcome = await runScript(input);
  const result = resultOf(outcome);
  const { exitCode } = outcome;
  const mode = input.context.manifest.deploy[environment].tags;

  const recorded =
    mode === 'off' ? null : { mode, tag: deployTagName(environment, started, result) };

  const tag = recorded?.tag ?? null;
  const output = { environment, ref, commit, version, result, exitCode, tag };
  const notes: Record<string, unknown> = { childExitCode: exitCode, deploy: output };
  const tagErrors = recorded ? await recordTag(input, notes, recorded) : [];
  const fields = { fields: notes };

  if (result === 'failed') {
    throw new Rejection(['deploy_failed', ...tagErrors], {
      ...fields,
      details: { stderr: '', exitCode, truncated: false },
    });
  }

  if (result !== 'succeeded') {
    throw new Rejection([interruptions[result], ...tagErrors], fields);
  }

  if (tagErrors.length) {
    throw new Rejection(tagErrors, fields);
  }

  return output;
}

function resultOf(outcome: ProcessOutcome): DeployResult {
  if (outcome.cancelled) {
    return 'cancelled';
  }

  if (outcome.timedOut) {
    return 'timed_out';
  }

  return processSucceeded(outcome) ? 'succeeded' : 'failed';
}

function runScript(input: RunScriptInput): Promise<ProcessOutcome> {
  const { runner, signal, prepared, worktree, environment, ref, context } = input;

  return runner.run({
    executable: '/bin/sh',
    argv: shellStart(prepared.command),
    cwd: join(worktree, prepared.folder),
    env: {
      ...Deno.env.toObject(),
      ...prepared.values,
      ACE_DEPLOY_ENV: environment,
      ACE_DEPLOY_REF: ref,
      ACE_DEPLOY_COMMIT: prepared.commit,
      ACE_DEPLOY_VERSION: prepared.version,
      ACE_PROJECT_ROOT: context.projectRoot,
    },
    stdin: 'closed',
    output: 'stream',
    timeoutMs: (prepared.timeoutSeconds as number) * 1000,
    signal,
    group: true,
  });
}

// The deploy happened whatever comes of the tag, so a refusal only adds its identifiers and what it
// found to the notes. A defect has no fields to carry the notes, so they go to the report.
async function recordTag(
  input: RunScriptInput,
  notes: Record<string, unknown>,
  { mode, tag }: { mode: 'push' | 'local'; tag: string },
): Promise<RejectionError[]> {
  const { tagGit, cleanupGit, notice, prepared } = input;

  try {
    await RecordTag.execute({
      tagGit,
      cleanupGit,
      notice,
      mode,
      repository: prepared.repository,
      commit: prepared.commit,
      tag,
    });

    return [];
  } catch (error) {
    if (!(error instanceof Rejection)) {
      Object.assign(currentTrace().report, notes);

      throw error;
    }

    Object.assign(notes, error.fields);

    return error.errors;
  }
}
