import { fail, succeed } from '@/core/operation.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { endpointURL } from '@/workspaces/identity.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

type OpenInput = {
  project: Project;
  workspace: Workspace | null;
  endpoint: string | null;
};

type OpenOutput = { endpoint: string; url: string };

function selectEndpoint({ project, endpoint }: OpenInput): string | undefined {
  return endpoint ?? project.manifest.defaults.endpoint;
}

function validate(input: OpenInput): string[] {
  const errors: string[] = [];
  const endpoint = selectEndpoint(input);

  if (!input.workspace) {
    errors.push('workspace_not_found');
  }

  if (!endpoint || !Object.hasOwn(input.project.manifest.endpoints, endpoint)) {
    errors.push('endpoint_unknown');
  }

  return errors;
}

// Resolves the endpoint URL only; opening a browser is outside this operation.
export function createOpen({ state, trace }: { state: State; trace: Trace }) {
  return operation<OpenInput, OpenOutput>('Stacks.Open', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const endpoint = selectEndpoint(input) as string;
    const workspace = input.workspace as Workspace;
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const reservations = registry.data.reservations.filter(
      (reservation) => reservation.workspaceId === workspace.id,
    );

    const url = endpointURL(input.project.manifest, reservations, endpoint);

    return url ? succeed({ endpoint, url }) : fail('endpoint_unavailable');
  });
}
