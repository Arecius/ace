import { FetchComposeServiceHashes } from '@/docker/operations/fetchComposeServiceHashes.ts';
import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation, Rejection } from '@/core/operation.ts';
import type { DockerInspection, Compose } from '@/docker/docker.ts';
import { changedServices } from '@/stacks/lib/configHashes.ts';
import { selectRoots } from '@/stacks/lib/upPlanning.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { listOwned } from '@/stacks/queries/listOwned.ts';

type FetchDefinitionChangesInput = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  services: string[];
};

/**
 * Stacks.FetchDefinitionChanges: compares the effective service definitions against the hashes of
 * the stack's existing containers, without saving a variant or proxy override.
 *
 * @returns The changed service names in order, or an empty list when the comparison is unavailable.
 */
export const FetchDefinitionChanges = operation({
  name: 'Stacks.FetchDefinitionChanges',
  context: ({ context }: FetchDefinitionChangesInput) => ({
    composeProject: context.composeProject,
  }),
  process,
});

async function process({
  compose,
  inspection,
  context,
  services,
}: FetchDefinitionChangesInput): Promise<string[]> {
  try {
    const invocation = await Prepare.execute({ compose, context, saveVariant: false });
    const { runtime } = plan(context.manifest, invocation.model, selectRoots(context, services));

    const answered = await FetchComposeServiceHashes.execute({
      compose,
      invocation,
      services: runtime,
      bestEffort: true,
    });

    if (!answered) {
      return [];
    }

    const { hashes: expected } = answered;
    const owned = await listOwned(inspection, context);

    return expected && owned ? changedServices(expected, owned) : [];
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return [];
  }
}
