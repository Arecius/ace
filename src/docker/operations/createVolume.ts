import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

type CreateVolumeInput = {
  docker: Pick<Docker, 'command'>;
  name: string;
  labels: Record<string, string>;
  driver?: { name: string; options: Record<string, string> };
};

/** Creates a named volume with the given labels and optional driver settings.
 * @returns The engine's response, including its exit status.
 */
export const CreateVolume = operation({
  name: 'Docker.CreateVolume',
  context: ({ name }: CreateVolumeInput) => ({ name }),
  process,
});

function process({ docker, name, labels, driver }: CreateVolumeInput): Promise<ProcessOutcome> {
  const options = driver
    ? [
        '--driver',
        driver.name,
        ...Object.entries(driver.options).flatMap(([key, value]) => ['--opt', `${key}=${value}`]),
      ]
    : [];

  return docker.command([
    'volume',
    'create',
    ...options,
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    name,
  ]);
}
