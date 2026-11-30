import { Rejection } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { Derive, type DerivedContext } from '@/stacks/operations/derive.ts';
import type { Probe } from '@/stacks/operations/resolvePorts.ts';

type Lookup = { inspection: DockerInspection; probe?: Probe };

// What is asked of a workspace that may not exist: everything `Stacks.Derive` takes but the
// inspection and the probe, which come from the lookup.
type DeriveRequest = Omit<Parameters<typeof Derive.execute>[0], 'inspection' | 'probe'>;

// The workspace as `Stacks.Derive` finds it; null when it does not exist.
export async function derivedIfExists(
  lookup: Lookup,
  asked: DeriveRequest,
): Promise<DerivedContext | null> {
  const { inspection, probe } = lookup;

  try {
    return await Derive.execute({ inspection, probe, ...asked });
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'workspace_not_found')) {
      return null;
    }

    throw error;
  }
}
