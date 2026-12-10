import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type ListVolumeContainerIdsInput = { docker: Pick<Docker, 'command'>; volume: string };

/** Finds containers that mount a volume, including stopped containers.
 * @returns The container IDs.
 * @error `docker_inspect_failed`: Docker refused the listing.
 * @error `permission_denied`: Docker denied the listing.
 */
export const ListVolumeContainerIds = operation({
  name: 'Docker.ListVolumeContainerIds',
  context: ({ volume }: ListVolumeContainerIdsInput) => ({ volume }),
  validate,

  process(_input, ids) {
    return ids;
  },
});

async function validate({ docker, volume }: ListVolumeContainerIdsInput): Promise<string[]> {
  const listed = await docker.command(['ps', '--all', '--quiet', '--filter', `volume=${volume}`]);

  if (!processSucceeded(listed)) {
    rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
