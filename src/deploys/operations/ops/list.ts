import { operation } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { sourceFolder } from '@/deploys/lib/checks.ts';
import { findEnvironment, summaryOf } from '@/deploys/lib/ops-checks.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type ListInput = { context: ResolveOutput; environment?: string };

export type OpsListing = {
  environments: {
    name: string;
    tasks: { name: string; readOnly: boolean; summary: string | null }[];
  }[];
};

/**
 * Ops.List: the ops tasks of one environment, or of all, by name. It reads the manifest and the
 * headers of the checkout a run would use: no Docker, no network and no environment files.
 *
 * @returns Each environment with its tasks, whether each is read-only and its summary.
 * @error `ops_environment_unknown`: the environment is not in ace.yaml.
 */
export function createList({ trace }: { trace: Trace }) {
  return operation({
    name: 'Ops.List',
    trace,
    validate,

    async process({ context, environment }: ListInput): Promise<OpsListing> {
      const names =
        environment === undefined ? Object.keys(context.manifest.deploy) : [environment];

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

      return { environments };
    },
  });

  function validate({ context, environment }: ListInput): void {
    if (environment !== undefined) {
      findEnvironment(context, environment);
    }
  }
}
