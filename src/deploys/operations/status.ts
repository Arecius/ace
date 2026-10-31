import { resolve } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { checkoutRun, readEnvironment, scriptProblem, sourceFolder } from '@/deploys/checks.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { scriptCommand } from '@/tasks/plan.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

type StatusInput = { context: ResolveOutput; environment: string; status: string };

// A warning names a file or a variable, never a value.
type DeployStatus = { exitCode: number | null; warning?: string };

const timeoutSeconds = 60;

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

// Runs the environment's status script from the primary checkout as it is now, with no worktree
// and no clean-tree check. The history is already out by then, so nothing here is a failure but
// the user's own cancel: whatever goes wrong is a warning.
export function createStatus({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  return operation<StatusInput, DeployStatus>(
    'Deploys.Status',
    trace,
    async ({ context, environment, status }) => {
      const folder = sourceFolder(context, context.manifest.deploy[environment]);
      const problem = await scriptProblem(resolve(folder, status));

      if (problem) {
        return succeed({ exitCode: null, warning: `${status} ${problems[problem]}` });
      }

      const refused: string[] = [];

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
        return succeed({
          exitCode: null,
          warning: `the status script did not run: ${refused.join(', ')}`,
        });
      }

      const outcome = await runner.run(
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
      );

      if (!outcome.success) {
        return succeed({
          exitCode: null,
          warning: `the status script could not start: ${outcome.errors.join(', ')}`,
        });
      }

      if (outcome.data.cancelled) {
        return fail('operation_cancelled');
      }

      const warning = warningOf(outcome.data);
      const { exitCode } = outcome.data;

      return succeed(warning ? { exitCode, warning } : { exitCode });
    },
  );
}
