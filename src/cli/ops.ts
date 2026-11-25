import { attempt, fail, type OperationResult, succeed } from '@/core/operation.ts';
import { type ProcessRunner, terminalGroups } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createPlan } from '@/deploys/operations/ops/plan.ts';
import { type Confirm, createRun } from '@/deploys/operations/ops/run.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import type { Arguments } from './arguments.ts';
import { untilHangup } from './deploys.ts';
import { createQuestion, type Question } from './question.ts';

type OpsCommand = {
  input: Arguments;
  context: ResolveOutput;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  environment: string;
  task: string;
};

// A terminal can answer; a program cannot, so with no terminal, or with --json, the task is refused.
function confirmWith(question: Question): Confirm {
  return async (text) => {
    const answer = await question(text);

    if (!answer.success) {
      return answer;
    }

    return answer.data === null ? fail('ops_confirmation_required') : succeed(answer.data);
  };
}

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

export async function runOps({
  input,
  context,
  trace,
  runner,
  signal,
  environment,
  task,
  ask,
  holdsTerminal,
  inputIsTerminal,
}: OpsCommand & {
  ask: (question: string) => void;
  holdsTerminal: () => Promise<boolean>;
  inputIsTerminal: () => boolean;
}): Promise<OperationResult<unknown>> {
  // The task takes the terminal only when both streams are the terminal and it writes them itself.
  // Output that passes through Ace keeps Ace in the foreground, because with `stty tostop` it would
  // be stopped on its first write from outside it. /dev/tty does not open for such a task.
  const relays = input.json || !Deno.stdout.isTerminal() || !Deno.stderr.isTerminal();
  const foreground = !relays && (await holdsTerminal());

  return untilHangup(signal, (cancelled) =>
    attempt(trace, () =>
      createRun({
        runner,
        signal: cancelled,
        trace,
        confirm: confirmWith(
          createQuestion({ input, inputIsTerminal, ask, runner, signal: cancelled }),
        ),
      }).execute({
        context,
        environment,
        task,
        forwarded: input.forwarded,
        yes: input.yes === true,
        foreground,
      }),
    ),
  );
}

export function planOps({
  input,
  context,
  trace,
  environment,
  task,
  inputIsTerminal,
}: Omit<OpsCommand, 'runner' | 'signal'> & {
  inputIsTerminal: () => boolean;
}): Promise<OperationResult<unknown>> {
  return attempt(trace, () =>
    createPlan({ trace }).execute({
      context,
      environment,
      task,
      forwarded: input.forwarded,
      yes: input.yes === true,
      canAsk: !input.json && inputIsTerminal(),
    }),
  );
}
