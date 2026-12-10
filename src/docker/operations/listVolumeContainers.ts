import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type ListVolumeContainersInput = { docker: Pick<Docker, 'command'>; volume: string };

/** Finds containers that mount a volume and reads their state and Compose metadata.
 * @returns Each container's ID, running state, one-off flag and service label.
 * @error `docker_inspect_failed`: Docker refused the listing.
 * @error `permission_denied`: Docker denied the listing.
 */
export const ListVolumeContainers = operation({
  name: 'Docker.ListVolumeContainers',
  context: ({ volume }: ListVolumeContainersInput) => ({ volume }),
  validate,

  process(_input, containers) {
    return containers;
  },
});

async function validate({ docker, volume }: ListVolumeContainersInput) {
  const listed = await docker.command([
    'ps',
    '--all',
    '--filter',
    `volume=${volume}`,
    '--format',
    '{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.oneoff"}}\t{{.Label "com.docker.compose.service"}}',
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, state, oneoff, service] = line.split('\t');

      return { id, running: state === 'running', oneoff: oneoff === 'True', service };
    });
}
