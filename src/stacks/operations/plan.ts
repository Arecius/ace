import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation, reject } from '@/core/operation.ts';
import type { Compose } from '@/docker/docker.ts';
import { plan } from '@/stacks/lib/plan.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type PlanInput = {
  compose: Compose;
  context: DerivedContext;
  services: string[];
};

type ValidatedPlan = { roots: string[] };

/**
 * Stacks.Plan: what `ace up` would start for the derived workspace, with the ports it resolved.
 *
 * @returns The roots, the services and builds they need, the repositories and the ports; with
 *   Compose files missing, only the roots, the ports and the files as `unresolved`.
 * @error `arguments_invalid`: `all` was named together with services.
 */
export const Plan = operation({
  name: 'Stacks.Plan',
  validate,
  process,
});

function validate({ context, services }: PlanInput): ValidatedPlan {
  const { defaults } = context.manifest;
  const roots = services.length ? services : defaults.services;

  if (roots.includes('all') && roots.length > 1) {
    return reject('arguments_invalid');
  }

  return { roots: roots[0] === 'all' ? defaults.services : roots };
}

async function process(input: PlanInput, { roots }: ValidatedPlan) {
  const { compose, context } = input;
  const { manifest, project, ports } = context;

  const endpoints = context.endpoints?.some((endpoint) => endpoint.hasDomain)
    ? context.endpoints
    : undefined;

  if (project.unresolvedDefinitions?.length) {
    return {
      roots,
      runtime: [],
      builds: [],
      repositories: [],
      ports,
      ...(endpoints ? { endpoints } : {}),
      unresolved: project.unresolvedDefinitions.map((file) => ({
        id: 'definition_missing',
        file,
      })),
    };
  }

  // A look at what `up` would do leaves nothing in the workspace: no variant, no proxy override.
  const { model } = await Prepare.execute({ compose, context, saveVariant: false });

  return { ...plan(manifest, model, roots), ports, ...(endpoints ? { endpoints } : {}) };
}
