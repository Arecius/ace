import { FetchComposeServiceHashes } from '@/docker/operations/fetchComposeServiceHashes.ts';
import { Prepare } from '@/stacks/operations/prepare.ts';
// What an `up` with nothing to start says about a stack whose definition changed since.
import { Rejection } from '@/core/operation.ts';
import type { DockerInspection, Compose } from '@/docker/docker.ts';
import { changedServices } from '@/workspaces/lib/configHashes.ts';
import { selectRoots } from '@/stacks/lib/upPlanning.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { plan } from '@/stacks/lib/plan.ts';
import { listOwned } from '@/stacks/queries/listOwned.ts';

export type DefinitionChanged = { services: string[]; command: string };

type Asked = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  services: string[];
};

// The field of the answer; none when nothing differs or it cannot be told, as the `up` that says
// so has already succeeded.
export async function definitionChange(
  asked: Asked,
): Promise<{ definitionChanged?: DefinitionChanged }> {
  const services = await differing(asked);

  if (!services.length) {
    return {};
  }

  const { workspaceName } = asked.context;
  const flag = workspaceName === 'default' ? '' : ` -w ${workspaceName}`;

  return { definitionChanged: { services, command: `ace up --build${flag}` } };
}

async function differing({ compose, inspection, context, services }: Asked): Promise<string[]> {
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
