import { operation, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type ListVolumesInput = {
  docker: Pick<Docker, 'command'>;
  label: string;
  labels: string[];
};

/** Lists the volumes with the given label and reads their requested label values.
 * @returns The names and labels in Docker's listing order.
 * @error `docker_inspect_failed`: Docker refused the listing.
 * @error `permission_denied`: Docker denied the listing.
 */
export const ListVolumes = operation({
  name: 'Docker.ListVolumes',
  context: ({ label }: ListVolumesInput) => ({ label }),
  validate,

  process(_input, listed) {
    return listed;
  },
});

async function validate({ docker, label, labels }: ListVolumesInput) {
  const listed = await docker.command([
    'volume',
    'ls',
    '--filter',
    `label=${label}`,
    '--format',
    ['{{.Name}}', ...labels.map((key) => `{{.Label "${key}"}}`)].join('\t'),
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, ...values] = line.split('\t');
      const selected = Object.fromEntries(labels.map((key, index) => [key, values[index]]));

      return { name, labels: selected };
    });
}
