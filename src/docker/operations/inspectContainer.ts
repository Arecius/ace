import { operation } from '@/core/operation.ts';
import { type Docker, type Inspection, tryInspect } from '@/docker/lib/client.ts';

type InspectContainerInput = {
  docker: Pick<Docker, 'inspect'>;
  // The container's ID or name.
  id: string;
  deadline?: number;
  // Lives with an inspection Docker could not run or refused: the result is then null.
  bestEffort?: boolean;
};

export type ContainerLook = { inspection: Inspection | null };

type InspectContainerOperation = {
  execute(input: InspectContainerInput & { bestEffort?: false }): Promise<ContainerLook>;
  execute(input: InspectContainerInput): Promise<ContainerLook | null>;
};

/** Inspects a container.
 * @returns The container's metadata under `inspection`, null there when Docker has no such
 *   container; null with `bestEffort` when Docker could not run or refused the inspection.
 * @error `docker_inspect_failed`: Docker refused the inspection.
 * @error `permission_denied`: Docker denied the inspection.
 * @error `docker_output_invalid`: Docker returned incomplete or invalid metadata.
 */
export const InspectContainer = operation({
  name: 'Docker.InspectContainer',
  context: ({ id }: InspectContainerInput) => ({ id }),
  validate,

  process(_input, looked) {
    return looked;
  },
}) as InspectContainerOperation;

async function validate(input: InspectContainerInput): Promise<ContainerLook | null> {
  const { docker, id, deadline, bestEffort = false } = input;

  if (bestEffort) {
    return tryInspect(docker, 'container', id, deadline);
  }

  return { inspection: await docker.inspect('container', id, deadline) };
}
