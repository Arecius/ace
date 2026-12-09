import { operation } from '@/core/operation.ts';
import type { Docker, Inspection } from '@/docker/lib/client.ts';

type InspectVolumeInput = { docker: Pick<Docker, 'inspect'>; name: string };

/** Inspects a named volume.
 * @returns The volume metadata, or null when Docker says the volume is missing.
 * @error `docker_inspect_failed`: Docker refused the inspection.
 * @error `permission_denied`: Docker denied the inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const InspectVolume = operation({
  name: 'Docker.InspectVolume',
  context: ({ name }: InspectVolumeInput) => ({ name }),

  process({ docker, name }): Promise<Inspection | null> {
    return docker.inspect('volume', name);
  },
});
