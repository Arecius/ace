import { operation, type OperationResult, reject, Rejection, unwrap } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { checkoutRun } from '@/deploys/checks.ts';
import {
  foregroundStart,
  type ProcessRunner,
  processSucceeded,
  unusableRecordFolder,
} from '@/infrastructure/process.ts';
import { inspectTask, type TaskInput } from '@/deploys/lib/ops-checks.ts';

// `foreground`: the task takes Ace's place as the terminal's foreground job and writes to the
// terminal itself. Otherwise it runs in a session of its own and its output passes through Ace.
type RunInput = TaskInput & { yes: boolean; foreground: boolean };

type OpsRun = { environment: string; task: string; exitCode: number | null };

// The person's answer: true to go on, false to stop.
export type Confirm = (question: string) => Promise<OperationResult<boolean>>;

/**
 * Ops.Run: runs one task from the primary checkout as it is now. It writes no record of any kind:
 * what a task did is in its output and in whatever the script itself keeps.
 *
 * @returns The environment, the task and its exit code.
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 * @error `ops_task_unknown`: the environment declares no such task.
 * @error `ops_script_missing:<script>`, `ops_script_not_executable:<script>`,
 *   `ops_script_not_executable:<script>:not_regular`: the task's script cannot be started.
 * @error `ops_environment_file_missing:<file>`, `ops_environment_file_malformed:<file>`,
 *   `ops_environment_file_unreadable:<file>`: an environment file cannot be used.
 * @error `ops_environment_refused:<variable>`, `ops_environment_value_refused:<variable>`: a
 *   variable cannot be passed on to the task.
 * @error `ops_temp_folder_unusable:<folder>`: a foreground task has nowhere to write its record.
 * @error `ops_confirmation_required`: the task asks first and there is nowhere to ask.
 * @error `ops_declined`: the person answered no.
 * @error `operation_cancelled`, `operation_timeout`: the task was cancelled or ran out of time;
 *   its exit code goes in the field `childExitCode`.
 * @error `ops_failed`: the task exited with an error; its exit code goes in the details and in
 *   the field `childExitCode`.
 * @error What the question or the process runner refuses passes through.
 */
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

  return operation({
    name: 'Ops.Run',
    trace,
    validate,

    async process({ context, environment, task, foreground }: RunInput, inspection) {
      const { definition, folder, command, values } = inspection;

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

      const outcome = unwrap(
        await runner.run({
          ...request,
          endGroup: true,
          ...(foreground ? { group: false, foreground: true, output: 'inherit' as const } : {}),
        }),
      );

      const { exitCode, cancelled, timedOut } = outcome;
      const fields = { childExitCode: exitCode };

      if (cancelled) {
        throw new Rejection(['operation_cancelled'], { fields });
      }

      if (timedOut) {
        throw new Rejection(['operation_timeout'], { fields });
      }

      if (!processSucceeded(outcome)) {
        throw new Rejection(['ops_failed'], {
          fields,
          details: { stderr: '', exitCode, truncated: false },
        });
      }

      // The command line reads the exit code of a task that succeeded from the report.
      report.childExitCode = exitCode;

      const ran: OpsRun = { environment, task, exitCode };

      return ran;
    },
  });

  // Every refusal comes before the question, and the question before the task starts.
  async function validate(input: RunInput) {
    const { environment, task, yes, foreground } = input;
    const inspection = await inspectTask(input);

    if (inspection.refusals.length) {
      return reject(inspection.refusals[0]);
    }

    // Before the question too: nobody confirms what cannot start.
    const unusable = foreground ? await unusableRecordFolder() : null;

    if (unusable) {
      return reject({ id: 'ops_temp_folder_unusable', folder: unusable });
    }

    if (!inspection.definition.readOnly && !yes) {
      const confirmed = unwrap(await confirm(`Run ${task} on ${environment}? [y/N] `));

      if (!confirmed) {
        return reject('ops_declined');
      }
    }

    return inspection;
  }
}
