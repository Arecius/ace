import { Rejection } from '@/core/operation.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import type { ResolvedWorkspace } from '@/projects/operations/resolve.ts';
import { Select, type SelectInput } from '@/projects/operations/select.ts';
import { Derive, type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';

type Lookup = { inspection: DockerInspection; probe?: Probe };

// What is asked of a workspace that may not exist: the selection, and everything `Stacks.Derive`
// takes but the resolved workspace, the inspection and the probe.
type DeriveRequest = SelectInput &
  Omit<Parameters<typeof Derive.execute>[0], 'resolved' | 'inspection' | 'probe'>;

// The workspace as `Stacks.Derive` finds it; null when it does not exist.
export async function derivedIfExists(
  lookup: Lookup,
  asked: DeriveRequest,
): Promise<DerivedContext | null> {
  const { inspection, probe } = lookup;
  const { directory, workspace, ...deriving } = asked;
  const resolved = await selected({ directory, workspace });

  return resolved && Derive.execute({ resolved, inspection, probe, ...deriving });
}

// The selected workspace; null when the project has none of that name.
async function selected(asked: SelectInput): Promise<ResolvedWorkspace | null> {
  try {
    return await Select.execute(asked);
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'workspace_not_found')) {
      return null;
    }

    throw error;
  }
}
