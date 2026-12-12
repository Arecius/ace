import { dirname, isAbsolute, join } from '@std/path';
import { MaxStderrLength, operation, reject, Rejection } from '@/core/operation.ts';
import { shellStart } from '@/deploys/lib/checks.ts';
import type { Git } from '@/git/git.ts';
import { AddDetachedWorktree } from '@/git/operations/addDetachedWorktree.ts';
import {
  type ProcessOutcome,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process/request.ts';

type PrepareWorktreeInput = {
  git: Git;
  runner: ProcessRunner;
  signal: AbortSignal;
  repository: string;
  commit: string;
  // The command the deploy runs; its first word is what the folder has to be able to run.
  command: string[];
  // The temporary folder made for this deploy, and the worktree to make inside it.
  folder: string;
  worktree: string;
};

/**
 * Deploys.PrepareWorktree: checks that the temporary folder lets programs run, then makes the
 * detached worktree of the commit the deploy runs from.
 *
 * @returns Nothing.
 * @error `deploy_temp_unavailable`: nothing could be written to the temporary folder.
 * @error `deploy_temp_not_executable` (`folder`, `reason`): the check program did not run in the
 *   temporary folder. `reason` says how it ended (`exited`, `timed_out` or `signalled`), and what
 *   the shell said goes in the details.
 * @error `operation_cancelled`: the deploy was cancelled during the check, or while Git made the
 *   worktree.
 * @error `deploy_worktree_failed`: Git could not make the worktree; what it said goes in the
 *   details.
 * @error What else Git refuses passes through.
 */
export const PrepareWorktree = operation({
  name: 'Deploys.PrepareWorktree',

  process,
});

async function process(input: PrepareWorktreeInput): Promise<void> {
  await checkFolderRuns(input);
  await addWorktree(input);
}

// On a mount that forbids running programs a script stops at the shell's bare refusal, and a
// deploy that never started would be tagged as failed. A program found on PATH is not affected.
async function checkFolderRuns(input: PrepareWorktreeInput): Promise<void> {
  const {
    runner,
    signal,
    command: [target],
    folder,
  } = input;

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

  const outcome = await running.finally(removeProbe.bind(null, probe));

  if (outcome.cancelled) {
    reject('operation_cancelled');
  }

  if (!processSucceeded(outcome)) {
    rejectProbe(dirname(folder), outcome);
  }
}

// The refusal keeps how the check ended and what the shell said: a folder that forbids programs, a
// busy host that ran out the deadline and a killed shell all look alike without them.
function rejectProbe(folder: string, outcome: ProcessOutcome): never {
  const { stderr, exitCode } = outcome;

  throw new Rejection([{ id: 'deploy_temp_not_executable', folder, reason: probeEnd(outcome) }], {
    details: {
      stderr: stderr.slice(0, MaxStderrLength),
      exitCode,
      truncated: outcome.truncated || stderr.length > MaxStderrLength,
      tool: 'sh',
    },
  });
}

function probeEnd({ timedOut, signal }: ProcessOutcome): 'timed_out' | 'signalled' | 'exited' {
  if (timedOut) {
    return 'timed_out';
  }

  return signal ? 'signalled' : 'exited';
}

async function addWorktree(input: PrepareWorktreeInput): Promise<void> {
  const { git, repository, worktree, commit } = input;

  try {
    await AddDetachedWorktree.execute({ git, repository, path: worktree, commit });
  } catch (error) {
    if (error instanceof Rejection && error.errors[0].id === 'git_failed') {
      throw new Rejection(['deploy_worktree_failed'], { details: error.details });
    }

    throw error;
  }
}

async function removeProbe(probe: string): Promise<void> {
  try {
    await Deno.remove(probe);
  } catch {
    // Probe cleanup never changes the outcome.
  }
}
