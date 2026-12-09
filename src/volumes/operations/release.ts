import { announce, recordChange } from '@/core/changes.ts';
import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, checkoutLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import type { Ownership, Snapshot } from '@/volumes/queries/snapshotOwners.ts';
import { hasComposeNameShape } from '@/projects/lib/composeName.ts';

// Whose these snapshots are (`snapshotOwners`).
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
    const gone = await docker.command(['volume', 'rm', volume.name]);

    (processSucceeded(gone) ? removed : notRemoved).push(volume.name);

    if (processSucceeded(gone) && volume.role === 'base') {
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
    unknown: gone.map(({ name, checkout }) => ({
      snapshot: name,
      checkout,
      command: `docker volume rm ${name}`,
    })),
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

  const bases = listed.filter(
    (volume) =>
      volume.role === 'base' &&
      hasComposeNameShape(projectId, volume.stack) &&
      !used.has(volume.name),
  );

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
  const listed = await docker.command([
    'volume',
    'ls',
    '--filter',
    `label=${roleLabel}`,
    '--format',
    `{{.Name}}\t{{.Label "${roleLabel}"}}\t{{.Label "${baseLabel}"}}\t{{.Label "${stackLabel}"}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "${checkoutLabel}"}}`,
  ]);

  if (!processSucceeded(listed)) {
    return rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, role, base, stack, composeProject, checkout = ''] = line.split('\t');

      return { name, role, base, stack: stack || composeProject, checkout };
    });
}
