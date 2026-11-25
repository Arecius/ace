import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import { plan } from '@/stacks/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type PlanInput = {
  context: DerivedContext;
  services: string[];
};

/**
 * Stacks.Plan: what `ace up` would start for the derived workspace, with the ports it resolved.
 *
 * @returns The roots, the services and builds they need, the repositories and the ports; with
 *   Compose files missing, only the roots, the ports and the files as `unresolved`.
 * @error `arguments_invalid`: `all` was named together with services.
 */
export function createPlan({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation({
    name: 'Stacks.Plan',
    trace,
    validate,

    async process({ context }: PlanInput, { roots }) {
      const { manifest, project, ports } = context;

      if (project.unresolvedDefinitions?.length) {
        return {
          roots,
          runtime: [],
          builds: [],
          repositories: [],
          ports,
          unresolved: project.unresolvedDefinitions.map((file) => ({
            id: 'definition_missing',
            file,
          })),
        };
      }

      const { model } = await compose.prepare({ context });

      return { ...plan(manifest, model, roots), ports };
    },
  });
}

function validate({ context, services }: PlanInput) {
  const { defaults } = context.manifest;
  const roots = services.length ? services : defaults.services;

  if (roots.includes('all') && roots.length > 1) {
    return reject('arguments_invalid');
  }

  return { roots: roots[0] === 'all' ? defaults.services : roots };
}
