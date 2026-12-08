import { announce, recordChange } from '@/core/changes.ts';
import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { hasComposeNameShape } from '@/projects/composeName.ts';

// Which of these stacks are the checkout's own (`checkoutStacks`).
export type OwnStacks = (stacks: string[]) => Promise<Set<string>>;

type ReleaseInput = {
  docker: Docker;
  projectId: string;
  own: OwnStacks;
  composeProject?: string;
  // The snapshots that may go: those the user was shown. Without it, every one nothing uses.
  only?: string[];
};

type SeedVolume = { name: string; role: string; base: string; stack: string };

/**
 * Volumes.Release: removes what an overlay seed leaves after its workspace's volumes go: with
 * `composeProject`, that workspace's upper volumes (Compose deletes only the overlay it
 * declares); then every snapshot (base) of this checkout that no upper uses any more. A snapshot of
 * another checkout, or of a folder this one cannot name, stays.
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

  const bases = await unused(input, listed, new Set(ownUppers.map(({ name }) => name)));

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

// The snapshots that would be left unused, and so go, once the volumes `going` are gone.
export async function unusedSnapshots(
  input: Pick<ReleaseInput, 'docker' | 'projectId' | 'own'> & { going: string[] },
): Promise<string[]> {
  const listed = await seedVolumes(input);
  const bases = await unused(input, listed, new Set(input.going));

  return bases.map(({ name }) => name);
}

// This checkout's snapshots that no upper outside `gone` uses.
async function unused(
  { projectId, own }: Pick<ReleaseInput, 'projectId' | 'own'>,
  listed: SeedVolume[],
  gone: Set<string>,
): Promise<SeedVolume[]> {
  const used = new Set(
    listed
      .filter((volume) => volume.role === 'upper' && !gone.has(volume.name))
      .map((volume) => volume.base),
  );

  const bases = listed.filter(
    (volume) =>
      volume.role === 'base' &&
      hasComposeNameShape(projectId, volume.stack) &&
      !used.has(volume.name),
  );

  if (!bases.length) {
    return [];
  }

  const mine = await own([...new Set(bases.map(({ stack }) => stack))]);

  return bases.filter(({ stack }) => mine.has(stack));
}

async function seedVolumes({ docker }: Pick<ReleaseInput, 'docker'>): Promise<SeedVolume[]> {
  const listed = await docker.command([
    'volume',
    'ls',
    '--filter',
    `label=${roleLabel}`,
    '--format',
    `{{.Name}}\t{{.Label "${roleLabel}"}}\t{{.Label "${baseLabel}"}}\t{{.Label "${stackLabel}"}}\t{{.Label "com.docker.compose.project"}}`,
  ]);

  if (!processSucceeded(listed)) {
    return rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, role, base, stack, composeProject] = line.split('\t');

      return { name, role, base, stack: stack || composeProject };
    });
}
