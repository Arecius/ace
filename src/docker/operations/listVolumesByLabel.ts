import { operation } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';

type ListVolumesByLabelInput = {
  inspection: Pick<DockerInspection, 'listByLabel'>;
  label: string;
  // Without a value, every volume that carries the label.
  value?: string;
};

/** Finds and inspects volumes whose label has the given value.
 * @returns The matching volumes' metadata.
 * @error `docker_inspect_failed`: Docker refused the listing or inspection.
 * @error `permission_denied`: Docker denied the listing or inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const ListVolumesByLabel = operation({
  name: 'Docker.ListVolumesByLabel',
  context: ({ label, value }: ListVolumesByLabelInput) => ({ label, value }),

  process({ inspection, label, value }): Promise<Inspection[]> {
    return inspection.listByLabel('volume', value === undefined ? label : `${label}=${value}`);
  },
});
