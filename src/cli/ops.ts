import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { type ProcessRunner, terminalGroups } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createPlan } from '@/ops/operations/plan.ts';
import { type Confirm, createRun } from '@/ops/operations/run.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';
import type { Arguments } from './arguments.ts';
import { untilHangup } from './deploys.ts';

type OpsCommand = {
  input: Arguments;
  context: ResolveOutput;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  environment: string;
  task: string;
};

// The shell reads a byte at a time up to the end of the line, so the script's stdin keeps the rest,
// and Ctrl-C ends the read as it does anything else in the foreground.
const readLine = 'IFS= read -r answer && printf %s "$answer"';

// A terminal can answer; a program cannot, so with no terminal, or with --json, the task is refused.
const canAsk = (input: Arguments) => !input.json && Deno.stdin.isTerminal();

function questionOn(
  { input, runner, signal }: Pick<OpsCommand, 'input' | 'runner' | 'signal'>,
  ask: (question: string) => void,
): Confirm {
  return async (question) => {
    if (!canAsk(input)) {
      return fail('ops_confirmation_required');
    }

    ask(question);

    const read = await runner.run({
      executable: '/bin/sh',
      argv: ['-c', readLine],
      cwd: '/',
      env: { PATH: '/usr/bin:/bin' },
      stdin: 'inherit',
      output: 'capture',
      timeoutMs: null,
      signal,
    });

    if (!read.success) {
      return read;
    }

    // Ctrl-C reaches this shell too, and it can end before Ace has seen the signal itself.
    if (read.data.cancelled || read.data.signal || read.data.exitCode === 130) {
      return fail('operation_cancelled');
    }

    const answer = read.data.stdout.trim().toLowerCase();

    return succeed(answer === 'y' || answer === 'yes');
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
}: OpsCommand & {
  ask: (question: string) => void;
  holdsTerminal: () => Promise<boolean>;
}): Promise<OperationResult<unknown>> {
  // The task takes the terminal only when both streams are the terminal and it writes them itself.
  // Output that passes through Ace keeps Ace in the foreground, because with `stty tostop` it would
  // be stopped on its first write from outside it. /dev/tty does not open for such a task.
  const relays = input.json || !Deno.stdout.isTerminal() || !Deno.stderr.isTerminal();
  const foreground = !relays && (await holdsTerminal());

  return untilHangup(signal, (cancelled) =>
    createRun({
      runner,
      signal: cancelled,
      trace,
      confirm: questionOn({ input, runner, signal: cancelled }, ask),
    }).execute({
      context,
      environment,
      task,
      forwarded: input.forwarded,
      yes: input.yes === true,
      foreground,
    }),
  );
}

export function planOps({
  input,
  context,
  trace,
  environment,
  task,
}: Omit<OpsCommand, 'runner' | 'signal'>): Promise<OperationResult<unknown>> {
  return createPlan({ trace }).execute({
    context,
    environment,
    task,
    forwarded: input.forwarded,
    yes: input.yes === true,
    canAsk: canAsk(input),
  });
}
