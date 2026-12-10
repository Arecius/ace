import { resolve } from '@std/path';
import { operation, type RejectionError } from '@/core/operation.ts';
import { commandOf, sourceFolder } from '@/deploys/lib/checks.ts';
import {
  findTask,
  type Inspection,
  type OpsTask,
  type TaskInput,
} from '@/deploys/lib/opsChecks.ts';
import { readEnvironment } from '@/deploys/queries/readEnvironment.ts';

// The refusals of a deploy's environment, which say what to do next in terms of an ops task.
const environmentRefusals: Record<string, string> = {
  deploy_environment_file_missing: 'ops_environment_file_missing',
  deploy_environment_file_malformed: 'ops_environment_file_malformed',
  deploy_environment_file_unreadable: 'ops_environment_file_unreadable',
  deploy_environment_refused: 'ops_environment_refused',
  deploy_environment_value_refused: 'ops_environment_value_refused',
};

/**
 * Ops.Inspect: what a run and a plan of an ops task both establish, in the same order: the task,
 * its script, its environment files and the variables it would get. A run stops at the first
 * refusal; a plan shows them all. Every refusal comes before the question, so nobody confirms what
 * cannot start. An environment or a task that is not declared is a rejection: there is nothing to
 * inspect.
 *
 * @returns The task, the folder it runs from, its command, its environment files and values, and
 *   in `refusals` what stops it from starting, in the order a run meets it: `ops_script_missing`,
 *   `ops_script_not_executable` (`script`, and `reason` `not_regular`),
 *   `ops_environment_file_missing`, `ops_environment_file_malformed`,
 *   `ops_environment_file_unreadable` (`file`), `ops_environment_refused`,
 *   `ops_environment_value_refused` (`variable`).
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 * @error `ops_task_unknown`: the environment declares no such task.
 */
export const Inspect = operation({
  name: 'Ops.Inspect',
  validate,
  process,
});

function validate({ context, environment, task }: TaskInput): OpsTask {
  return findTask(context, environment, task);
}

async function process(input: TaskInput, definition: OpsTask): Promise<Inspection> {
  const { context, environment, forwarded } = input;
  const { environmentFiles } = context.manifest.deploy[environment];
  const folder = sourceFolder(context, context.manifest.deploy[environment]);
  const refusals: RejectionError[] = [];

  if (definition.script !== undefined) {
    const refusal = await scriptRefusal(folder, definition.script);

    if (refusal) {
      refusals.push(refusal);
    }
  }

  const values = await readEnvironment(
    folder,
    environmentFiles,
    collectRefusal.bind(null, refusals),
  );

  return {
    definition,
    folder,
    command: commandOf(definition, forwarded),
    environmentFiles,
    values,
    refusals,
  };
}

// Decided as the caller, by the shell that will start it, and a script is read as well as executed.
// Nothing here opens the path: a FIFO would wait for a writer.
async function scriptRefusal(folder: string, script: string): Promise<RejectionError | null> {
  const path = resolve(folder, script);

  try {
    if (!(await Deno.stat(path)).isFile) {
      return { id: 'ops_script_not_executable', script, reason: 'not_regular' };
    }
  } catch {
    return { id: 'ops_script_missing', script };
  }

  const { success } = await new Deno.Command('/bin/sh', {
    args: ['-c', 'test -r "$0" && test -x "$0"', path],
    clearEnv: true,
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output();

  return success ? null : { id: 'ops_script_not_executable', script };
}

function renamed(error: RejectionError): RejectionError {
  return { ...error, id: environmentRefusals[error.id] };
}

function collectRefusal(
  refusals: RejectionError[],
  _name: string,
  error: RejectionError | null,
): void {
  if (error) {
    refusals.push(renamed(error));
  }
}
