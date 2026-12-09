import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type FetchContainerLogsInput = { docker: Pick<Docker, 'command'>; container: string };

/** Reads the output Docker retained for a container.
 * @returns Docker's outcome with the standard output and error streams.
 */
export const FetchContainerLogs = operation({
  name: 'Docker.FetchContainerLogs',
  context: ({ container }: FetchContainerLogsInput) => ({ container }),
  process,
});

function process({ docker, container }: FetchContainerLogsInput) {
  return docker.command(['logs', container]);
}
