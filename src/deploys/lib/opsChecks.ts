import { reject, type RejectionError } from '@/core/operation.ts';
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

export type HelpWarning = {
  environment: string;
  task: string | null;
  script: string | null;
  problem: 'no_help' | 'unreadable' | 'no_summary';
};
