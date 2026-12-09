import { resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { sourceFolder } from '@/deploys/lib/checks.ts';
import { findEnvironment, findTask } from '@/deploys/lib/opsChecks.ts';
import { printable } from '@/core/text.ts';
import { readHeader } from '@/deploys/queries/readHeader.ts';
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
export const DeployHelp = operation({
  name: 'Deploys.Help',
  validate: validateDeployHelp,
  process: processDeployHelp,
});

/**
 * Ops.Help: the help of one ops task: the top of its script, or the summary ace.yaml gives it.
 *
 * @returns One entry with the task's summary and text, null where it has none.
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 * @error `ops_task_unknown`: the environment declares no such task.
 */
export const OpsHelp = operation({
  name: 'Ops.Help',
  validate: validateOpsHelp,
  process: processOpsHelp,
});

function validateDeployHelp(input: DeployHelpInput): ReturnType<typeof findEnvironment> {
  const { context, environment } = input;

  return Object.hasOwn(context.manifest.deploy, environment)
    ? findEnvironment(context, environment)
    : reject('deploy_environment_unknown');
}

async function processDeployHelp(
  input: DeployHelpInput,
  found: ReturnType<typeof findEnvironment>,
): Promise<DeployHelp> {
  const { context, environment } = input;
  const folder = sourceFolder(context, found);

  const scripts = [found.script, found.status].flatMap(definedScript);

  const help = await Promise.all(scripts.map((path) => entryOf(folder, path)));

  return { environment, help };
}

function validateOpsHelp(input: OpsHelpInput): ReturnType<typeof findTask> {
  const { context, environment, task } = input;

  return findTask(context, environment, task);
}

async function processOpsHelp(
  input: OpsHelpInput,
  found: ReturnType<typeof findTask>,
): Promise<OpsHelp> {
  const { context, environment, task } = input;
  const { script, summary } = found;
  const folder = sourceFolder(context, context.manifest.deploy[environment]);

  if (script !== undefined) {
    return { environment, task, help: [await entryOf(folder, script)] };
  }

  const said = summary === undefined ? null : printable(summary);

  return { environment, task, help: [{ script: null, summary: said, text: said }] };
}

async function entryOf(folder: string, script: string): Promise<ScriptEntry> {
  const { help } = await readHeader(resolve(folder, script));

  return { script, summary: help?.summary ?? null, text: help?.text ?? null };
}

function definedScript(path: string | undefined): string[] {
  return path === undefined ? [] : [path];
}
