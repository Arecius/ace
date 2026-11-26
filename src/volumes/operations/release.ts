import { operation, rejectTool } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { baseLabel, roleLabel, stackLabel } from '@/volumes/operations/seed.ts';
import { hasComposeNameShape } from '@/projects/compose-name.ts';

type ReleaseInput = { projectId: string; composeProject?: string };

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
export function createRelease({ docker, trace }: { docker: Docker; trace: Trace }) {
  return operation({
    name: 'Volumes.Release',
    trace,
    validate,

    async process(_input: ReleaseInput, { doomed }) {
      const removed: string[] = [];
      const notRemoved: string[] = [];

      for (const volume of doomed) {
        const gone = await docker.command(['volume', 'rm', volume.name]);

        (processSucceeded(gone) ? removed : notRemoved).push(volume.name);
      }

      return { removed, notRemoved };
    },
  });

  async function validate({ projectId, composeProject }: ReleaseInput) {
    const listed = await seedVolumes();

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

  async function seedVolumes(): Promise<SeedVolume[]> {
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
}
