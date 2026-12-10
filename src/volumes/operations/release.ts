import { announce, recordChange } from '@/core/changes.ts';
import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { seedVolumes } from '@/volumes/queries/seedVolumes.ts';
import { unusedBases } from '@/volumes/queries/unusedBases.ts';

// A seed snapshot; `checkout` is the folder of the checkout that made it, empty on one made without
// that label.
export type Snapshot = { name: string; stack: string; checkout: string };

// By name: `own` are this checkout's; `gone` were made by a checkout that is not at its folder any
// more, so nothing says whose they are now. The rest are another checkout's.
export type Ownership = { own: Set<string>; gone: Set<string> };

// Whose these snapshots are. The caller knows the checkouts and their workspaces; volumes do not.
export type OwnSnapshots = (snapshots: Snapshot[]) => Promise<Ownership>;

type ReleaseInput = {
  docker: Docker;
  projectId: string;
  own: OwnSnapshots;
  composeProject?: string;
  // The snapshots that may go: those the user was shown. Without it, every one nothing uses.
  only?: string[];
};

/**
 * Volumes.Release: removes what an overlay seed leaves after its workspace's volumes go: with
 * `composeProject`, that workspace's upper volumes (Compose deletes only the overlay it
 * declares); then every snapshot (base) of this checkout that no upper uses any more. A snapshot of
 * another checkout, or of one that is gone, stays.
 *
 * @returns The names of the volumes deleted (`removed`) and of those Docker refused to delete
 * (`notRemoved`).
 * @error `docker_inspect_failed`: Docker could not list the seed volumes.
 */
export const Release = operation({
  name: 'Volumes.Release',
  validate,

  process,
});

async function validate(input: ReleaseInput) {
  const { docker, composeProject, only } = input;
  const listed = await seedVolumes({ docker });

  const ownUppers = listed.filter(
    (volume) => volume.role === 'upper' && volume.stack === composeProject,
  );

  const { own: bases } = await unusedBases(
    input,
    listed,
    new Set(ownUppers.map(({ name }) => name)),
  );

  return {
    doomed: [...ownUppers, ...bases.filter(({ name }) => !only || only.includes(name))],
  };
}

async function process({ docker }: ReleaseInput, { doomed }: Awaited<ReturnType<typeof validate>>) {
  const removed: string[] = [];
  const notRemoved: string[] = [];

  for (const volume of doomed) {
    const [gone] = await RemoveVolumes.execute({ docker, names: [volume.name] });

    (gone ? removed : notRemoved).push(volume.name);

    if (gone && volume.role === 'base') {
      announce({ id: 'snapshot_deleted', snapshot: volume.name });
      recordChange('snapshotsDeleted', { snapshot: volume.name, stack: volume.stack });
    }
  }

  return { removed, notRemoved };
}
