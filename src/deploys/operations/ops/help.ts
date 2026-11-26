import { resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { sourceFolder } from '@/deploys/lib/checks.ts';
import { findEnvironment, findTask } from '@/deploys/lib/ops-checks.ts';
import { printable } from '@/core/text.ts';
import { readHeader } from '@/deploys/lib/header.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ScriptEntry = { script: string | null; summary: string | null; text: string | null };

type DeployHelpInput = { context: ResolveOutput; environment: string };
type OpsHelpInput = DeployHelpInput & { task: string };

type DeployHelp = { environment: string; help: ScriptEntry[] };
type OpsHelp = DeployHelp & { task: string };

// Both read the file in the current checkout. They run nothing, read no environment file and need
// neither Docker nor the network.

/**
 * Deploys.Help: the help written at the top of an environment's deploy and status scripts.
 *
 * @returns One entry for each script the environment declares, with its summary and text, null
 *   where the script has none.
 * @error `deploy_environment_unknown`: the environment is not in ace.yaml.
 */
export function createDeployHelp({ trace }: { trace: Trace }) {
  return operation({
    name: 'Deploys.Help',
    trace,
    validate: ({ context, environment }: DeployHelpInput) =>
      Object.hasOwn(context.manifest.deploy, environment)
        ? findEnvironment(context, environment)
        : reject('deploy_environment_unknown'),

    async process({ context, environment }, found): Promise<DeployHelp> {
      const folder = sourceFolder(context, found);

      const scripts = [found.script, found.status].flatMap((path) =>
        path === undefined ? [] : [path],
      );

      const help = await Promise.all(scripts.map((path) => entryOf(folder, path)));

      return { environment, help };
    },
  });
}

/**
 * Ops.Help: the help of one ops task: the top of its script, or the summary ace.yaml gives it.
 *
 * @returns One entry with the task's summary and text, null where it has none.
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 * @error `ops_task_unknown`: the environment declares no such task.
 */
export function createOpsHelp({ trace }: { trace: Trace }) {
  return operation({
    name: 'Ops.Help',
    trace,
    validate: ({ context, environment, task }: OpsHelpInput) =>
      findTask(context, environment, task),

    async process({ context, environment, task }, { script, summary }): Promise<OpsHelp> {
      const folder = sourceFolder(context, context.manifest.deploy[environment]);

      if (script !== undefined) {
        return { environment, task, help: [await entryOf(folder, script)] };
      }

      const said = summary === undefined ? null : printable(summary);

      return { environment, task, help: [{ script: null, summary: said, text: said }] };
    },
  });
}

async function entryOf(folder: string, script: string): Promise<ScriptEntry> {
  const { help } = await readHeader(resolve(folder, script));

  return { script, summary: help?.summary ?? null, text: help?.text ?? null };
}
