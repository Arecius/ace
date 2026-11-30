import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { hasComposeNameShape } from '@/projects/composeName.ts';

type ReleaseInput = { docker: Docker; projectId: string; composeProject?: string };

type SeedVolume = { name: string; role: string; base: string; stack: string };

/**
 * Volumes.Release: removes what an overlay seed leaves after its workspace's volumes go: with
 * `composeProject`, that workspace's upper volumes (Compose deletes only the overlay it
 * declares); then every snapshot (base) of the project no upper uses any more.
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

async function validate({ docker, projectId, composeProject }: ReleaseInput) {
  const listed = await seedVolumes({ docker });

  const ownUppers = listed.filter(
    (volume) => volume.role === 'upper' && volume.stack === composeProject,
  );

  const kept = listed.filter((volume) => volume.role === 'upper' && !ownUppers.includes(volume));
  const used = new Set(kept.map((volume) => volume.base));

  const unusedBases = listed.filter(
    (volume) =>
      volume.role === 'base' &&
      hasComposeNameShape(projectId, volume.stack) &&
      !used.has(volume.name),
  );

  return { doomed: [...ownUppers, ...unusedBases] };
}

async function process({ docker }: ReleaseInput, { doomed }: Awaited<ReturnType<typeof validate>>) {
  const removed: string[] = [];
  const notRemoved: string[] = [];

  for (const volume of doomed) {
    const gone = await docker.command(['volume', 'rm', volume.name]);

    (processSucceeded(gone) ? removed : notRemoved).push(volume.name);
  }

  return { removed, notRemoved };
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
