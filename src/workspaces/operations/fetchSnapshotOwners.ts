import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { Ownership, Snapshot } from '@/volumes/operations/release.ts';
import { snapshotOwners } from '@/workspaces/queries/snapshotOwners.ts';

type FetchSnapshotOwnersInput = {
  manifest: Manifest;
  projectRoot: string;
  snapshots: Snapshot[];
};

/**
 * Workspaces.FetchSnapshotOwners: classifies seed snapshots by their checkout.
 *
 * @returns The names of this checkout's snapshots and those whose checkout is gone.
 */
export const FetchSnapshotOwners = operation({
  name: 'Workspaces.FetchSnapshotOwners',
  context: ({ manifest }: FetchSnapshotOwnersInput) => ({ project: manifest.project.id }),
  process({ manifest, projectRoot, snapshots }): Promise<Ownership> {
    return snapshotOwners({ manifest, projectRoot }, snapshots);
  },
});
