import { announce, recordChange } from '@/core/changes.ts';
import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { FetchVolumeRemovalCommand } from '@/docker/operations/fetchVolumeRemovalCommand.ts';
import { ListVolumes } from '@/docker/operations/listVolumes.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { baseLabel, checkoutLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';

// A seed snapshot; `checkout` is the folder of the checkout that made it, empty on one made without
// that label.
export type Snapshot = { name: string; stack: string; checkout: string };

// By name: `own` are this checkout's; `gone` were made by a checkout that is not at its folder any
// more, so nothing says whose they are now. The rest are another checkout's.
export type Ownership = { own: Set<string>; gone: Set<string> };

// Whose these snapshots are. The caller knows the checkouts and their workspaces; volumes do not.
export type OwnSnapshots = (snapshots: Snapshot[]) => Promise<Ownership>;

// A snapshot nothing uses whose checkout is gone: `command` deletes it, which only a person does.
export type UnknownSnapshot = { snapshot: string; checkout: string; command: string };

type ReleaseInput = {
  docker: Docker;
  projectId: string;
  own: OwnSnapshots;
  composeProject?: string;
  // The snapshots that may go: those the user was shown. Without it, every one nothing uses.
  only?: string[];
};

type SeedVolume = Snapshot & { role: string; base: string };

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

  const { own: bases } = await unused(input, listed, new Set(ownUppers.map(({ name }) => name)));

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

// What would be left unused once the volumes `going` are gone: this checkout's snapshots, which go,
// and those of a checkout that is gone, which stay.
export async function unusedSnapshots(
  input: Pick<ReleaseInput, 'docker' | 'projectId' | 'own'> & { going: string[] },
): Promise<{ own: string[]; unknown: UnknownSnapshot[] }> {
  const listed = await seedVolumes(input);
  const { own, gone } = await unused(input, listed, new Set(input.going));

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

// The snapshots that no upper outside `going` uses, by whose they are.
async function unused(
  { projectId, own }: Pick<ReleaseInput, 'projectId' | 'own'>,
  listed: SeedVolume[],
  going: Set<string>,
): Promise<{ own: SeedVolume[]; gone: SeedVolume[] }> {
  const used = new Set(
    listed
      .filter((volume) => volume.role === 'upper' && !going.has(volume.name))
      .map((volume) => volume.base),
  );

  const bases: SeedVolume[] = [];

  for (const volume of listed.filter(({ role }) => role === 'base')) {
    const { workspacePart } = await FetchComposeNameMatch.execute({
      project: projectId,
      stack: volume.stack,
    });

    if (workspacePart !== null && !used.has(volume.name)) {
      bases.push(volume);
    }
  }

  if (!bases.length) {
    return { own: [], gone: [] };
  }

  const owners = await own(bases);

  return {
    own: bases.filter(({ name }) => owners.own.has(name)),
    gone: bases.filter(({ name }) => owners.gone.has(name)),
  };
}

async function seedVolumes({ docker }: Pick<ReleaseInput, 'docker'>): Promise<SeedVolume[]> {
  const composeProjectLabel = 'com.docker.compose.project';

  const listed = await ListVolumes.execute({
    docker,
    label: roleLabel,
    labels: [roleLabel, baseLabel, stackLabel, composeProjectLabel, checkoutLabel],
  });

  return listed.map(({ name, labels }) => ({
    name,
    role: labels[roleLabel],
    base: labels[baseLabel],
    stack: labels[stackLabel] || labels[composeProjectLabel],
    checkout: labels[checkoutLabel] ?? '',
  }));
}
