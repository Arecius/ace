import { operation } from '@/core/operation.ts';
import { createDocker } from '@/docker/lib/client.ts';

type CreateClientInput = Parameters<typeof createDocker>[0];

/** Creates a Docker handle for an independently cancellable run.
 * @returns The handle bound to the supplied runner and signal.
 */
export const CreateClient = operation({
  name: 'Docker.CreateClient',
  process,
});

function process(input: CreateClientInput) {
  return createDocker(input);
}
