import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { FetchVolumeRemovalCommand } from '@/docker/operations/fetchVolumeRemovalCommand.ts';
import type { OwnSnapshots } from '@/volumes/operations/release.ts';
import { seedVolumes } from '@/volumes/queries/seedVolumes.ts';
import { unusedBases } from '@/volumes/queries/unusedBases.ts';

type ListUnusedSnapshotsInput = {
  docker: Docker;
  projectId: string;
  own: OwnSnapshots;
  // The volumes about to go; an upper among them no longer holds its snapshot.
  going: string[];
};

// A snapshot nothing uses whose checkout is gone: `command` deletes it, which only a person does.
export type UnknownSnapshot = { snapshot: string; checkout: string; command: string };

/**
 * Volumes.ListUnusedSnapshots: what would be left unused once the volumes `going` are gone: this
 * checkout's snapshots, which go, and those of a checkout that is gone, which stay.
 *
 * @returns The names of this checkout's unused snapshots (`own`) and, for those of a gone
 * checkout, the snapshot, its checkout and the command that deletes it (`unknown`).
 * @error `docker_inspect_failed`: Docker could not list the seed volumes.
 */
export const ListUnusedSnapshots = operation({
  name: 'Volumes.ListUnusedSnapshots',
  validate,
  process,
});

async function validate(input: ListUnusedSnapshotsInput) {
  const listed = await seedVolumes(input);

  return unusedBases(input, listed, new Set(input.going));
}

async function process(
  _input: ListUnusedSnapshotsInput,
  { own, gone }: Awaited<ReturnType<typeof validate>>,
): Promise<{ own: string[]; unknown: UnknownSnapshot[] }> {
  return {
    own: own.map(({ name }) => name),
    unknown: await Promise.all(
      gone.map(async ({ name, checkout }) => ({
        snapshot: name,
        checkout,
        command: await FetchVolumeRemovalCommand.execute({ name }),
      })),
    ),
  };
}
