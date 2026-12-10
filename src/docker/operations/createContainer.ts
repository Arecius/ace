import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type CreateContainerInput = {
  docker: Pick<Docker, 'command'>;
  name: string;
  // Each `key=value`, in the order given.
  labels: string[];
  network: string;
  image: string;
  command: string[];
  deadline?: number;
  // A container Docker could not be asked to create counts as `refused`.
  bestEffort?: boolean;
};

// `id` is null when Docker created it without printing its ID.
export type ContainerCreation =
  | { created: true; id: string | null }
  | { created: false; refusal: 'image_missing' | 'name_taken' | 'refused' };

/** Creates a container that is not started, from a local image only (it never pulls).
 * @returns The new container's ID, or why Docker did not create it: the image is not local
 *   (`image_missing`), another container has the name (`name_taken`), or any other refusal.
 */
export const CreateContainer = operation({
  name: 'Docker.CreateContainer',
  context: ({ name }: CreateContainerInput) => ({ name }),
  process,
});

async function process(input: CreateContainerInput): Promise<ContainerCreation> {
  const { docker, name, labels, network, image, command, deadline, bestEffort = false } = input;

  const argv = [
    'create',
    '--name',
    name,
    ...labels.flatMap((label) => ['--label', label]),
    '--network',
    network,
    '--pull',
    'never',
    image,
    ...command,
  ];

  const created = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!created) {
    return { created: false, refusal: 'refused' };
  }

  if (processSucceeded(created)) {
    return { created: true, id: created.stdout.trim() || null };
  }

  if (/no such image/i.test(created.stderr)) {
    return { created: false, refusal: 'image_missing' };
  }

  return {
    created: false,
    refusal: /already in use/i.test(created.stderr) ? 'name_taken' : 'refused',
  };
}
