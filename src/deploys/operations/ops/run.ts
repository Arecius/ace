import { fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { checkoutRun } from '@/deploys/checks.ts';
import {
  foregroundStart,
  type ProcessRunner,
  processSucceeded,
  unusableRecordFolder,
} from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { inspectTask, type TaskInput } from '@/deploys/lib/ops-checks.ts';

// `foreground`: the task takes Ace's place as the terminal's foreground job and writes to the
// terminal itself. Otherwise it runs in a session of its own and its output passes through Ace.
type RunInput = TaskInput & { yes: boolean; foreground: boolean };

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
    const { context, environment, task, yes, foreground } = input;
    const inspected = await inspectTask(input);

    if (!inspected.success) {
      return inspected;
    }

    const { definition, folder, command, values, refusals } = inspected.data;

    if (refusals.length) {
      return fail(refusals[0]);
    }

    // Before the question too: nobody confirms what cannot start.
    const unusable = foreground ? await unusableRecordFolder() : null;

    if (unusable) {
      return fail(`ops_temp_folder_unusable:${unusable}`);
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
      start: foreground ? foregroundStart : undefined,
    });

    const outcome = await runner.run({
      ...request,
      endGroup: true,
      ...(foreground ? { group: false, foreground: true, output: 'inherit' as const } : {}),
    });

    if (!outcome.success) {
      return outcome;
    }

    const { exitCode, cancelled, timedOut } = outcome.data;

    report.childExitCode = exitCode;

    if (cancelled) {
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
