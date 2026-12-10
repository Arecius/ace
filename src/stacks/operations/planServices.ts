import { operation } from '@/core/operation.ts';
import type { ComposeModel } from '@/docker/docker.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { type Plan, plan } from '@/stacks/lib/plan.ts';

type PlanServicesInput = { manifest: Manifest; model: ComposeModel; roots: string[] };

/**
 * Stacks.PlanServices: plans the services and build inputs for roots in a rendered Compose model.
 *
 * @returns The roots, runtime services, builds and repositories in dependency order.
 * @error `service_unknown`: a root or declared service reference is absent from Compose.
 * @error `volume_unknown`: a declared volume is absent from Compose.
 * @error `build_owner_invalid`: an image does not match its build owner, or that owner cannot build.
 * @error `dependency_cycle`: the Compose, build owner or repository dependencies form a cycle.
 * @error `reference_unknown`: a required repository is missing from the manifest.
 */
export const PlanServices = operation({
  name: 'Stacks.PlanServices',
  context: ({ manifest, roots }: PlanServicesInput) => ({ project: manifest.project.id, roots }),
  validate,
  process(_input, planned) {
    return planned;
  },
});

function validate({ manifest, model, roots }: PlanServicesInput): Plan {
  return plan(manifest, model, roots);
}
