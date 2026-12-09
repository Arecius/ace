import { operation } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/docker/lib/client.ts';

type ListContainersByLabelInput = {
  inspection: Pick<DockerInspection, 'listByLabel'>;
  label: string;
  // Without a value, every container that carries the label.
  value?: string;
};

/** Finds and inspects containers whose label has the given value.
 * @returns The matching containers' metadata.
 * @error `docker_inspect_failed`: Docker refused the listing or inspection.
 * @error `permission_denied`: Docker denied the listing or inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const ListContainersByLabel = operation({
  name: 'Docker.ListContainersByLabel',
  context: ({ label, value }: ListContainersByLabelInput) => ({ label, value }),

  validate,

  process(_input, containers): Inspection[] {
    return containers;
  },
});

function validate({ inspection, label, value }: ListContainersByLabelInput) {
  return inspection.listByLabel('container', value === undefined ? label : `${label}=${value}`);
}
