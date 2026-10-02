import { fail, succeed } from '@/core/operation.ts';
import type { Compose } from '@/infrastructure/compose.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { plan } from '@/stacks/plan.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

type PlanInput = {
  context: DerivedContext;
  services: string[];
};

// What `ace up` would start for the derived workspace, with the ports it resolved.
export function createPlan({ compose, trace }: { compose: Compose; trace: Trace }) {
  return operation('Stacks.Plan', trace, async ({ context, services }: PlanInput) => {
    const { manifest, project } = context;
    const roots = services.length ? services : manifest.defaults.services;

    if (roots.includes('all') && roots.length > 1) {
      return fail('arguments_invalid');
    }

    const selectedRoots = roots[0] === 'all' ? manifest.defaults.services : roots;

    if (project.unresolvedDefinitions?.length) {
      return succeed({
        roots: selectedRoots,
        runtime: [],
        builds: [],
        repositories: [],
        ports: context.ports,
        unresolved: project.unresolvedDefinitions.map((path) => ({
          id: 'definition_missing',
          path,
        })),
      });
    }

    const prepared = await compose.prepare({ context });

    if (!prepared.success) {
      return prepared;
    }

    const planned = plan(manifest, prepared.data.model, selectedRoots);

    return planned.success ? succeed({ ...planned.data, ports: context.ports }) : planned;
  });
}
