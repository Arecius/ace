import { operation } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';

type ListNetworksByLabelInput = {
  inspection: Pick<DockerInspection, 'listByLabel'>;
  label: string;
  // Without a value, every network that carries the label.
  value?: string;
};

/** Finds and inspects networks whose label has the given value.
 * @returns The matching networks' metadata.
 * @error `docker_inspect_failed`: Docker refused the listing or inspection.
 * @error `permission_denied`: Docker denied the listing or inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const ListNetworksByLabel = operation({
  name: 'Docker.ListNetworksByLabel',
  context: ({ label, value }: ListNetworksByLabelInput) => ({ label, value }),

  process({ inspection, label, value }): Promise<Inspection[]> {
    return inspection.listByLabel('network', value === undefined ? label : `${label}=${value}`);
  },
});
