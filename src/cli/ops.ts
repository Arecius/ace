import { fail, type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { type ProcessRunner, terminalGroups } from '@/infrastructure/process.ts';
import type { Trace } from '@/core/trace.ts';
import { Plan } from '@/deploys/operations/ops/plan.ts';
import { Run } from '@/deploys/operations/ops/run.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import type { Arguments } from './arguments.ts';
import { untilHangup } from './deploys.ts';
import { createQuestion } from './question.ts';

type OpsCommand = {
  input: Arguments;
  context: ResolveOutput;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  environment: string;
  task: string;
};

type OpsRun = OpsCommand & {
  ask: (question: string) => void;
  hold: () => () => void;
  holdsTerminal: () => Promise<boolean>;
  inputIsTerminal: () => boolean;
};

// One run of the task: whether it was confirmed, and whether it takes the terminal.
type OpsAttempt = { run: OpsRun; cancelled: AbortSignal; foreground: boolean };

// Whether stdin is the terminal and Ace is its foreground job. Not when Ace was started in the
// background, or under `setsid`: a shell taking the terminal then would stop, or find none.
export async function foregroundOnTerminal(): Promise<boolean> {
  if (!Deno.stdin.isTerminal()) {
    return false;
  }

  const { success, stdout } = await new Deno.Command('/bin/sh', {
    args: ['-c', terminalGroups],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin' },
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
  }).output();

  const [group, foreground] = new TextDecoder().decode(stdout).trim().split(/\s+/);

  return success && group === foreground;
}

// Runs the task once. The exit code of a task that succeeded is in the report too, as that of one
// that failed.
async function runConfirmed(
  attempted: OpsAttempt,
  confirmed: boolean,
): Promise<OperationResult<unknown>> {
  const { run, cancelled, foreground } = attempted;
  const { input, context, trace, runner, environment, task } = run;

  const ran = await attempt(trace, () =>
    Run.execute({
      runner,
      signal: cancelled,
      context,
      environment,
      task,
      forwarded: input.forwarded,
      confirmed,
      foreground,
    }),
  );

  if (ran.success) {
    const { report } = trace;

    report.childExitCode = ran.data.exitCode;
  }

  return ran;
}

// The operation never asks: it refuses a task that changes things until the run is confirmed,
// after every other refusal. Only then is the person asked, and the task run.
async function runAfterAsking(attempted: OpsAttempt): Promise<OperationResult<unknown>> {
  const { run, cancelled } = attempted;
  const { input, runner, environment, task, ask, hold, inputIsTerminal } = run;
  const refused = await runConfirmed(attempted, input.yes === true);

  if (refused.success || refused.errors[0].id !== 'ops_confirmation_required') {
    return refused;
  }

  const question = createQuestion({
    input,
    inputIsTerminal,
    ask,
    hold,
    runner,
    signal: cancelled,
  });

  const answer = await question(`Run ${task} on ${environment}? [y/N] `);

  if (!answer.success) {
    return answer;
  }

  // A terminal can answer; a program cannot, so with no terminal, or with --json, the refusal
  // stands.
  if (answer.data === null) {
    return refused;
  }

  return answer.data ? runConfirmed(attempted, true) : fail('ops_declined');
}

export async function runOps(run: OpsRun): Promise<OperationResult<unknown>> {
  const { input, signal, holdsTerminal } = run;

  // The task takes the terminal only when both streams are the terminal and it writes them itself.
  // Output that passes through Ace keeps Ace in the foreground, because with `stty tostop` it would
  // be stopped on its first write from outside it. /dev/tty does not open for such a task.
  const relays = input.json || !Deno.stdout.isTerminal() || !Deno.stderr.isTerminal();
  const foreground = !relays && (await holdsTerminal());

  return untilHangup(signal, (cancelled) => runAfterAsking({ run, cancelled, foreground }));
}

export function planOps(
  command: Omit<OpsCommand, 'runner' | 'signal'> & { inputIsTerminal: () => boolean },
): Promise<OperationResult<unknown>> {
  const { input, context, trace, environment, task, inputIsTerminal } = command;

  return attempt(trace, () =>
    Plan.execute({
      context,
      environment,
      task,
      forwarded: input.forwarded,
      yes: input.yes === true,
      canAsk: !input.json && inputIsTerminal(),
    }),
  );
}
