import { resolve } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { readEnvironment, shellStart, sourceFolder } from '@/deploys/checks.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { scriptCommand } from '@/tasks/plan.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

type StatusInput = { context: ResolveOutput; environment: string; status: string };

// A warning names a file or a variable, never a value.
type DeployStatus = { exitCode: number | null; warning?: string };

const timeoutSeconds = 60;

async function scriptProblem(path: string, status: string): Promise<string | null> {
  try {
    const { isFile, mode } = await Deno.stat(path);

    if (!isFile) {
      return `${status} does not exist in the checkout`;
    }

    // Any of the three execute bits, as a digit of the mode in octal.
    return /[1357]/.test((mode ?? 0).toString(8).slice(-3)) ? null : `${status} is not executable`;
  } catch {
    return `${status} does not exist in the checkout`;
  }
}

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
      const problem = await scriptProblem(resolve(folder, status), status);

      if (problem) {
        return succeed({ exitCode: null, warning: problem });
      }

      const problems: string[] = [];

      const values = await readEnvironment(
        folder,
        context.manifest.deploy[environment].environmentFiles,
        (_, error) => {
          if (error) {
            problems.push(error);
          }
        },
      );

      if (problems.length) {
        return succeed({
          exitCode: null,
          warning: `the status script did not run: ${problems.join(', ')}`,
        });
      }

      const outcome = await runner.run({
        executable: '/bin/sh',
        argv: shellStart([scriptCommand(status)]),
        cwd: folder,
        env: {
          ...Deno.env.toObject(),
          ...values,
          ACE_DEPLOY_ENV: environment,
          ACE_PROJECT_ROOT: context.projectRoot,
        },
        stdin: 'closed',
        output: 'stream',
        timeoutMs: timeoutSeconds * 1000,
        signal,
        group: true,
      });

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
