import { rejectTool, unwrap } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { hasComposeNameShape } from '@/projects/compose-name.ts';

type SeedVolume = { name: string; role: string; base: string; stack: string };

// What an overlay seed leaves after its workspace's volumes go: with `composeProject`, that
// workspace's upper volumes (Compose deletes only the overlay it declares); then every snapshot
// (base) of the project no upper uses any more. Returns the volumes deleted; rejects with
// `docker_inspect_failed` when Docker cannot list the seed volumes.
export async function releaseSeeds(
  docker: Docker,
  { projectId, composeProject }: { projectId: string; composeProject?: string },
): Promise<string[]> {
  const listed = await seedVolumes(docker);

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

  const removed: string[] = [];

  for (const volume of [...ownUppers, ...unusedBases]) {
    const gone = unwrap(await docker.command(['volume', 'rm', volume.name]));

    if (processSucceeded(gone)) {
      removed.push(volume.name);
    }
  }

  return removed;
}

async function seedVolumes(docker: Docker): Promise<SeedVolume[]> {
  const listed = unwrap(
    await docker.command([
      'volume',
      'ls',
      '--filter',
      `label=${roleLabel}`,
      '--format',
      `{{.Name}}\t{{.Label "${roleLabel}"}}\t{{.Label "${baseLabel}"}}\t{{.Label "${stackLabel}"}}\t{{.Label "com.docker.compose.project"}}`,
    ]),
  );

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
