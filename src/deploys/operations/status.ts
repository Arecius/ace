import { resolve } from '@std/path';
import { operation, reject, Rejection, type RejectionError } from '@/core/operation.ts';
import { checkoutRun, sourceFolder } from '@/deploys/lib/checks.ts';
import { readEnvironment } from '@/deploys/queries/readEnvironment.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { scriptCommand } from '@/infrastructure/scriptCommand.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type StatusInput = {
  runner: ProcessRunner;
  signal: AbortSignal;
  context: ResolveOutput;
  environment: string;
  status: string;
};

// A warning names a file or a variable, never a value.
export type DeployStatus = { exitCode: number | null; warning?: string };

/**
 * Deploys.Status: runs the environment's status script from the primary checkout as it is now,
 * with no worktree and no clean-tree check. The history is already out by then, so nothing here is
 * a failure but the user's own cancel: whatever goes wrong is a warning.
 *
 * @returns The script's exit code, null when it did not run, and a warning when something went
 *   wrong.
 * @error `operation_cancelled`: the user cancelled the script.
 */
export const Status = operation({
  name: 'Deploys.Status',

  process,
});

async function process(input: StatusInput): Promise<DeployStatus> {
  const { runner, signal, context, environment, status } = input;
  const timeoutSeconds = 60;

  const problems = {
    missing: 'does not exist in the checkout',
    not_executable: 'is not executable',
  };

  const folder = sourceFolder(context, context.manifest.deploy[environment]);
  const problem = await scriptProblem(resolve(folder, status));

  if (problem) {
    return { exitCode: null, warning: `${status} ${problems[problem]}` };
  }

  const refused: RejectionError[] = [];

  const values = await readEnvironment(
    folder,
    context.manifest.deploy[environment].environmentFiles,
    collectRefusal.bind(null, refused),
  );

  if (refused.length) {
    return {
      exitCode: null,
      warning: `the status script did not run: ${refused.map(named).join(', ')}`,
    };
  }

  let outcome: ProcessOutcome;

  try {
    outcome = await runner.run(
      checkoutRun({
        context,
        environment,
        folder,
        command: [scriptCommand(status)],
        host: Deno.env.toObject(),
        values,
        stdin: 'closed',
        timeoutMs: timeoutSeconds * 1000,
        signal,
      }),
    );
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return {
      exitCode: null,
      warning: `the status script could not start: ${error.errors.map(named).join(', ')}`,
    };
  }

  if (outcome.cancelled) {
    return reject('operation_cancelled');
  }

  const warning = warningOf(outcome, timeoutSeconds);
  const { exitCode } = outcome;

  return warning ? { exitCode, warning } : { exitCode };
}

function collectRefusal(
  refused: RejectionError[],
  _name: string,
  error: RejectionError | null,
): void {
  if (error) {
    refused.push(error);
  }
}

// An error inside a warning sentence a person reads: its identifier, then what it is about.
function named({ id, ...parameters }: RejectionError): string {
  return [id, ...Object.values(parameters)].join(':');
}

function warningOf(
  { exitCode, signal, timedOut }: ProcessOutcome,
  timeoutSeconds: number,
): string | null {
  if (timedOut) {
    return `the status script did not finish within ${timeoutSeconds} seconds`;
  }

  if (signal) {
    return `the status script was stopped by ${signal}`;
  }

  return exitCode ? `the status script exited with code ${exitCode}` : null;
}

// What a script of the checkout has to pass before it is started.
async function scriptProblem(path: string): Promise<'missing' | 'not_executable' | null> {
  try {
    const { isFile, mode } = await Deno.stat(path);

    if (!isFile) {
      return 'missing';
    }

    // Any of the three execute bits, as a digit of the mode in octal.
    return /[1357]/.test((mode ?? 0).toString(8).slice(-3)) ? null : 'not_executable';
  } catch {
    return 'missing';
  }
}
