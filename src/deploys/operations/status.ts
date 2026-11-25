import { resolve } from '@std/path';
import { attempt, operation, reject, type RejectionError } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { checkoutRun, readEnvironment, scriptProblem, sourceFolder } from '@/deploys/lib/checks.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process.ts';
import { scriptCommand } from '@/tasks/plan.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type StatusInput = { context: ResolveOutput; environment: string; status: string };

// A warning names a file or a variable, never a value.
type DeployStatus = { exitCode: number | null; warning?: string };

const timeoutSeconds = 60;

// An error inside a warning sentence a person reads: its identifier, then what it is about.
function named({ id, ...parameters }: RejectionError): string {
  return [id, ...Object.values(parameters)].join(':');
}

const problems = {
  missing: 'does not exist in the checkout',
  not_executable: 'is not executable',
};

function warningOf({ exitCode, signal, timedOut }: ProcessOutcome): string | null {
  if (timedOut) {
    return `the status script did not finish within ${timeoutSeconds} seconds`;
  }

  if (signal) {
    return `the status script was stopped by ${signal}`;
  }

  return exitCode ? `the status script exited with code ${exitCode}` : null;
}

/**
 * Deploys.Status: runs the environment's status script from the primary checkout as it is now,
 * with no worktree and no clean-tree check. The history is already out by then, so nothing here is
 * a failure but the user's own cancel: whatever goes wrong is a warning.
 *
 * @returns The script's exit code, null when it did not run, and a warning when something went
 *   wrong.
 * @error `operation_cancelled`: the user cancelled the script.
 */
export function createStatus({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  return operation({
    name: 'Deploys.Status',
    trace,

    async process({ context, environment, status }: StatusInput): Promise<DeployStatus> {
      const folder = sourceFolder(context, context.manifest.deploy[environment]);
      const problem = await scriptProblem(resolve(folder, status));

      if (problem) {
        return { exitCode: null, warning: `${status} ${problems[problem]}` };
      }

      const refused: RejectionError[] = [];

      const values = await readEnvironment(
        folder,
        context.manifest.deploy[environment].environmentFiles,
        (_, error) => {
          if (error) {
            refused.push(error);
          }
        },
      );

      if (refused.length) {
        return {
          exitCode: null,
          warning: `the status script did not run: ${refused.map(named).join(', ')}`,
        };
      }

      const outcome = await attempt(null, () =>
        runner.run(
          checkoutRun({
            context,
            environment,
            folder,
            command: [scriptCommand(status)],
            values,
            stdin: 'closed',
            timeoutMs: timeoutSeconds * 1000,
            signal,
          }),
        ),
      );

      if (!outcome.success) {
        return {
          exitCode: null,
          warning: `the status script could not start: ${outcome.errors.map(named).join(', ')}`,
        };
      }

      if (outcome.data.cancelled) {
        return reject('operation_cancelled');
      }

      const warning = warningOf(outcome.data);
      const { exitCode } = outcome.data;

      return warning ? { exitCode, warning } : { exitCode };
    },
  });
}
