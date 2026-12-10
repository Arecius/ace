import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { CreateVolume } from '@/docker/operations/createVolume.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type CreateOverlayVolumeInput = {
  docker: Pick<Docker, 'command'>;
  name: string;
  base: string;
  upper: string;
  labels: Record<string, string>;
};

/** Creates a local-driver overlay volume with the given base and writable layer.
 * @returns The engine's response to volume creation, including its exit status.
 * @error `docker_inspect_failed`: Docker could not provide an absolute mountpoint.
 * @error `permission_denied`: Docker denied access to a mountpoint.
 */
export const CreateOverlayVolume = operation({
  name: 'Docker.CreateOverlayVolume',
  context: ({ name, base, upper }: CreateOverlayVolumeInput) => ({ name, base, upper }),
  validate,

  process({ docker, name, labels }, { lower, changes }) {
    return CreateVolume.execute({
      docker,
      name,
      labels,
      driver: {
        name: 'local',
        options: {
          type: 'overlay',
          device: 'overlay',
          o: `lowerdir=${lower},upperdir=${changes}/upper,workdir=${changes}/work`,
        },
      },
    });
  },
});

async function validate({ docker, base, upper }: CreateOverlayVolumeInput) {
  const lower = await volumeMountpoint(docker, base);
  const changes = await volumeMountpoint(docker, upper);

  return { lower, changes };
}

async function volumeMountpoint(docker: Pick<Docker, 'command'>, name: string): Promise<string> {
  const inspected: ProcessOutcome = await docker.command([
    'volume',
    'inspect',
    '--format',
    '{{.Mountpoint}}',
    name,
  ]);

  const path = inspected.stdout.trim();

  return processSucceeded(inspected) && path.startsWith('/')
    ? path
    : rejectTool('docker', 'docker_inspect_failed', inspected);
}
