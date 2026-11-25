import { resolve } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { sourceFolder } from '@/deploys/checks.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { type Environment, findEnvironment, findTask } from '@/deploys/lib/ops-checks.ts';
import { printable } from '@/core/text.ts';
import { readHeader } from '@/deploys/lib/header.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

type ScriptEntry = { script: string | null; summary: string | null; text: string | null };

type DeployHelp = { environment: string; help: ScriptEntry[] };
type OpsHelp = DeployHelp & { task: string };

async function entryOf(folder: string, script: string): Promise<ScriptEntry> {
  const { help } = await readHeader(resolve(folder, script));

  return { script, summary: help?.summary ?? null, text: help?.text ?? null };
}

// Both read the file in the current checkout. They run nothing, read no environment file and need
// neither Docker nor the network.
export function createDeployHelp({ trace }: { trace: Trace }) {
  return operation<{ context: ResolveOutput; environment: string }, DeployHelp>(
    'Deploys.Help',
    trace,
    async ({ context, environment }) => {
      const found = findEnvironment(context, environment);

      if (!found.success) {
        return found;
      }

      const folder = sourceFolder(context, found.data);
      const { script, status } = found.data as Environment;

      const scripts = [script, status].flatMap((path) => (path === undefined ? [] : [path]));
      const help = await Promise.all(scripts.map((path) => entryOf(folder, path)));

      return succeed({ environment, help });
    },
  );
}

export function createOpsHelp({ trace }: { trace: Trace }) {
  return operation<{ context: ResolveOutput; environment: string; task: string }, OpsHelp>(
    'Ops.Help',
    trace,
    async ({ context, environment, task }) => {
      const found = findTask(context, environment, task);

      if (!found.success) {
        return found;
      }

      const { script, summary } = found.data;
      const folder = sourceFolder(context, context.manifest.deploy[environment]);

      if (script !== undefined) {
        return succeed({ environment, task, help: [await entryOf(folder, script)] });
      }

      const said = summary === undefined ? null : printable(summary);

      return succeed({
        environment,
        task,
        help: [{ script: null, summary: said, text: said }],
      });
    },
  );
}
