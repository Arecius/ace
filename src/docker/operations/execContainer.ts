import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type ExecContainerInput = {
  docker: Pick<Docker, 'command'>;
  container: string;
  command: string[];
};

/** Runs a command in an active container.
 * @returns The command's output and exit status.
 */
export const ExecContainer = operation({
  name: 'Docker.ExecContainer',
  context: ({ container }: ExecContainerInput) => ({ container }),
  process,
});

function process({ docker, container, command }: ExecContainerInput) {
  return docker.command(['exec', container, ...command]);
}
