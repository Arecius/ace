import { fail, succeed } from '@/core/operation.ts';
import { sourceFolder } from '@/deploys/checks.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { findEnvironment, summaryOf } from '@/deploys/lib/ops-checks.ts';
import type { ResolveOutput } from '@/workspaces/operations/resolve.ts';

type ListInput = { context: ResolveOutput; environment?: string };

export type OpsListing = {
  environments: {
    name: string;
    tasks: { name: string; readOnly: boolean; summary: string | null }[];
  }[];
};

// Reads the manifest and the headers of the checkout a run would use: no Docker, no network and no
// environment files.
export function createList({ trace }: { trace: Trace }) {
  return operation<ListInput, OpsListing>('Ops.List', trace, async ({ context, environment }) => {
    if (environment !== undefined && !findEnvironment(context, environment).success) {
      return fail('ops_environment_unknown');
    }

    const names = environment === undefined ? Object.keys(context.manifest.deploy) : [environment];
    const environments: OpsListing['environments'] = [];

    for (const name of names.sort()) {
      const definition = context.manifest.deploy[name];
      const folder = sourceFolder(context, definition);
      const tasks: OpsListing['environments'][number]['tasks'] = [];

      for (const [task, declared] of Object.entries(definition.ops).sort()) {
        tasks.push({
          name: task,
          readOnly: declared.readOnly,
          summary: await summaryOf(folder, declared),
        });
      }

      environments.push({ name, tasks });
    }

    return succeed({ environments });
  });
}
