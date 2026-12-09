import { Rejection } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { ownedContainers } from '@/stacks/queries/ownedContainers.ts';

// The containers of the workspace's Compose project; null when Docker could not be asked.
export async function listOwned(
  inspection: DockerInspection,
  context: DerivedContext,
): Promise<Inspection[] | null> {
  try {
    return await ownedContainers(inspection, context);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}
