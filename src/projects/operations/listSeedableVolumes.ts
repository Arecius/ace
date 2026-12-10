import { operation } from '@/core/operation.ts';
import type { InitVolume } from '@/projects/operations/planInit.ts';

type ListSeedableVolumesInput = { volumes: InitVolume[] };

/**
 * Projects.ListSeedableVolumes: picks the draft volumes a new workspace can copy.
 *
 * @returns The workspace-scoped volumes in the draft's order.
 */
export const ListSeedableVolumes = operation({
  name: 'Projects.ListSeedableVolumes',
  process({ volumes }: ListSeedableVolumesInput) {
    return volumes.filter(({ scope }) => scope === 'workspace');
  },
});
