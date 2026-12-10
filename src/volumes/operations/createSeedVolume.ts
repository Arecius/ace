import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { CreateOverlayVolume } from '@/docker/operations/createOverlayVolume.ts';
import { CreateVolume } from '@/docker/operations/createVolume.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type CreateSeedVolumeInput = {
  docker: Docker;
  name: string;
  labels: Record<string, string>;
  overlay?: { base: string; upper: string };
};

/** Allocates a volume used by a copy, overlay or seed probe.
 * @returns Nothing.
 * @error `volume_copy_failed`: Docker refused to create the volume.
 * @error `docker_inspect_failed`: Docker could not provide an overlay mountpoint.
 * @error `permission_denied`: Docker denied access.
 */
export const CreateSeedVolume = operation({
  name: 'Volumes.CreateSeedVolume',
  context: ({ name }: CreateSeedVolumeInput) => ({ name }),
  validate,
  process() {},
});

async function validate({ docker, name, labels, overlay }: CreateSeedVolumeInput): Promise<void> {
  const created = overlay
    ? await CreateOverlayVolume.execute({ docker, name, labels, ...overlay })
    : await CreateVolume.execute({ docker, name, labels });

  if (!processSucceeded(created)) {
    rejectTool('docker', 'volume_copy_failed', created);
  }
}
