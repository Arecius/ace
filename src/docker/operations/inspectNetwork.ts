import { operation } from '@/core/operation.ts';
import type { Docker, Inspection } from '@/docker/lib/client.ts';

type InspectNetworkInput = { docker: Pick<Docker, 'inspect'>; name: string; deadline?: number };

/** Inspects one network.
 * @returns Its metadata, or null when Docker says it is missing.
 * @error `docker_inspect_failed`: Docker refused the inspection.
 * @error `permission_denied`: Docker denied the inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const InspectNetwork = operation({
  name: 'Docker.InspectNetwork',
  context: ({ name }: InspectNetworkInput) => ({ name }),
  validate,

  process(_input, inspected): Inspection | null {
    return inspected;
  },
});

function validate({ docker, name, deadline }: InspectNetworkInput) {
  return docker.inspect('network', name, deadline);
}
