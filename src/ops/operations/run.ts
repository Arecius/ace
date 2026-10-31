import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { checkoutRun } from '@/deploys/checks.ts';
import {
  foregroundStart,
  type ProcessRequest,
  type ProcessRunner,
  processSucceeded,
} from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { inspectTask, type TaskInput } from '@/ops/checks.ts';

// How a task meets the terminal. `foreground`: it takes Ace's place as the terminal's foreground job,
// with `output` saying whether it writes to the terminal itself. Null: there is no terminal for it
// to take, so it runs in a session of its own.
type TerminalUse = { output: ProcessRequest['output'] } | null;

type RunInput = TaskInput & { yes: boolean; terminal: TerminalUse };

type OpsRun = { environment: string; task: string; exitCode: number | null };

// The person's answer: true to go on, false to stop.
export type Confirm = (question: string) => Promise<OperationResult<boolean>>;

// Runs one task from the primary checkout as it is now. It writes no record of any kind: what a
// task did is in its output and in whatever the script itself keeps.
export function createRun({
  runner,
  signal,
  trace,
  confirm,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
  confirm: Confirm;
}) {
  const { report } = trace;

  return operation<RunInput, OpsRun>('Ops.Run', trace, async (input) => {
    const { context, environment, task, yes, terminal } = input;
    const inspected = await inspectTask(input);

    if (!inspected.success) {
      return inspected;
    }

    const { definition, folder, command, values, refusals } = inspected.data;

    if (refusals.length) {
      return fail(refusals[0]);
    }

    if (!definition.readOnly && !yes) {
      const answer = await confirm(`Run ${task} on ${environment}? [y/N] `);

      if (!answer.success) {
        return answer;
      }

      if (!answer.data) {
        return fail('ops_declined');
      }
    }

    const request = checkoutRun({
      context,
      environment,
      folder,
      command,
      values,
      variables: { ACE_OPS_TASK: task },
      // An interactive or following command reads the terminal itself.
      stdin: 'inherit',
      timeoutMs: definition.timeoutSeconds * 1000,
      signal,
      start: terminal ? foregroundStart : undefined,
    });

    const outcome = await runner.run({
      ...request,
      endGroup: true,
      ...(terminal ? { group: false, foreground: true, output: terminal.output } : {}),
    });

    if (!outcome.success) {
      return outcome;
    }

    const { exitCode, cancelled, timedOut } = outcome.data;

    report.childExitCode = exitCode;

    // On a terminal, Ctrl-C and a closed terminal reach the job and not Ace.
    if (cancelled || (terminal && (exitCode === 130 || exitCode === 129))) {
      return fail('operation_cancelled');
    }

    if (timedOut) {
      return fail('operation_timeout');
    }

    return processSucceeded(outcome.data)
      ? succeed({ environment, task, exitCode })
      : failWithDetails('ops_failed', { stderr: '', exitCode });
  });
}
