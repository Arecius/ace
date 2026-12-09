import { resolve } from '@std/path';
import { reject, type RejectionError } from '@/core/operation.ts';
import { commandOf, sourceFolder } from '@/deploys/lib/checks.ts';
import { readEnvironment } from '@/deploys/queries/readEnvironment.ts';
import { printable } from '@/core/text.ts';
import { readHeader } from '@/deploys/queries/readHeader.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

export type Environment = Manifest['deploy'][string];

export type OpsTask = Environment['ops'][string];

export type TaskInput = {
  context: ResolveOutput;
  environment: string;
  task: string;
  forwarded: string[];
};

export type Inspection = {
  definition: OpsTask;
  // The folder the task runs from.
  folder: string;
  command: string[];
  environmentFiles: string[];
  // Never shown, stored or traced: only a run reads this, to hand it to the task.
  values: Record<string, string>;
  // What stops the task from starting, in the order a run meets it.
  refusals: RejectionError[];
};

// The refusals of a deploy's environment, which say what to do next in terms of an ops task.
const environmentRefusals: Record<string, string> = {
  deploy_environment_file_missing: 'ops_environment_file_missing',
  deploy_environment_file_malformed: 'ops_environment_file_malformed',
  deploy_environment_file_unreadable: 'ops_environment_file_unreadable',
  deploy_environment_refused: 'ops_environment_refused',
  deploy_environment_value_refused: 'ops_environment_value_refused',
};

function renamed(error: RejectionError): RejectionError {
  return { ...error, id: environmentRefusals[error.id] };
}

// Own keys only, so `constructor` is no environment and no task. Rejects with
// `ops_environment_unknown`.
export function findEnvironment({ manifest }: ResolveOutput, environment: string): Environment {
  return Object.hasOwn(manifest.deploy, environment)
    ? manifest.deploy[environment]
    : reject('ops_environment_unknown');
}

// Rejects with `ops_environment_unknown` or `ops_task_unknown`.
export function findTask(context: ResolveOutput, environment: string, task: string): OpsTask {
  const { ops } = findEnvironment(context, environment);

  return Object.hasOwn(ops, task) ? ops[task] : reject('ops_task_unknown');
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

export async function summaryOf(folder: string, task: OpsTask): Promise<string | null> {
  if (task.script === undefined) {
    return task.summary === undefined ? null : printable(task.summary);
  }

  return (await readHeader(resolve(folder, task.script))).help?.summary ?? null;
}

// What a run and a plan both establish, in the same order. A run stops at the first refusal; a plan
// shows them all. Every refusal comes before the question, so nobody confirms what cannot start.
// An environment or a task that is not declared is a rejection: there is nothing to inspect.
export async function inspectTask(input: TaskInput): Promise<Inspection> {
  const { context, environment, task, forwarded } = input;

  const definition = findTask(context, environment, task);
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

export type HelpWarning = {
  environment: string;
  task: string | null;
  script: string | null;
  problem: 'no_help' | 'unreadable' | 'no_summary';
};

async function scriptWarning(
  folder: string,
  script: string,
  owner: Pick<HelpWarning, 'environment' | 'task'>,
): Promise<HelpWarning[]> {
  const { help, readable } = await readHeader(resolve(folder, script));

  if (help) {
    return [];
  }

  return [{ ...owner, script, problem: readable ? 'no_help' : 'unreadable' }];
}

// For `ace doctor`: each declared script with no help, each `argv` task with no summary.
export async function helpWarnings(context: ResolveOutput): Promise<HelpWarning[]> {
  const warnings: HelpWarning[] = [];

  for (const [environment, definition] of Object.entries(context.manifest.deploy).sort()) {
    const folder = sourceFolder(context, definition);
    const owner = { environment, task: null };

    for (const script of [definition.script, definition.status]) {
      if (script !== undefined) {
        warnings.push(...(await scriptWarning(folder, script, owner)));
      }
    }

    for (const [task, declared] of Object.entries(definition.ops).sort()) {
      if (declared.script !== undefined) {
        warnings.push(...(await scriptWarning(folder, declared.script, { environment, task })));
      } else if (declared.summary === undefined) {
        warnings.push({ environment, task, script: null, problem: 'no_summary' });
      }
    }
  }

  return warnings;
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
