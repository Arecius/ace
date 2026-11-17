import { type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { hasComposeNameShape } from '@/workspaces/compose-name.ts';

type SeedVolume = { name: string; role: string; base: string; stack: string };

async function seedVolumes(docker: Docker): Promise<OperationResult<SeedVolume[]>> {
  const listed = await docker.command([
    'volume',
    'ls',
    '--filter',
    `label=${roleLabel}`,
    '--format',
    `{{.Name}}\t{{.Label "${roleLabel}"}}\t{{.Label "${baseLabel}"}}\t{{.Label "${stackLabel}"}}\t{{.Label "com.docker.compose.project"}}`,
  ]);

  if (!listed.success) {
    return listed;
  }

  if (!processSucceeded(listed.data)) {
    return toolFailure('docker', 'docker_inspect_failed', listed.data);
  }

  return succeed(
    listed.data.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, role, base, stack, composeProject] = line.split('\t');

        return { name, role, base, stack: stack || composeProject };
      }),
  );
}

// What an overlay seed leaves after its workspace's volumes go: with `composeProject`, that
// workspace's upper volumes (Compose deletes only the overlay it declares); then every snapshot
// (base) of the project no upper uses any more. Returns the volumes deleted.
export async function releaseSeeds(
  docker: Docker,
  { projectId, composeProject }: { projectId: string; composeProject?: string },
): Promise<OperationResult<string[]>> {
  const listed = await seedVolumes(docker);

  if (!listed.success) {
    return listed;
  }

  const ownUppers = listed.data.filter(
    (volume) => volume.role === 'upper' && volume.stack === composeProject,
  );

  const kept = listed.data.filter(
    (volume) => volume.role === 'upper' && !ownUppers.includes(volume),
  );

  const used = new Set(kept.map((volume) => volume.base));

  const unusedBases = listed.data.filter(
    (volume) =>
      volume.role === 'base' &&
      hasComposeNameShape(projectId, volume.stack) &&
      !used.has(volume.name),
  );

  const removed: string[] = [];

  for (const volume of [...ownUppers, ...unusedBases]) {
    const gone = await docker.command(['volume', 'rm', volume.name]);

    if (!gone.success) {
      return gone;
    }

    if (processSucceeded(gone.data)) {
      removed.push(volume.name);
    }
  }

  return succeed(removed);
}
