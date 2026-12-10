import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';

type StopContainersInput = { docker: Pick<Docker, 'command'>; ids: string[] };

/** Asks Docker to stop the given containers.
 * @returns The engine's response, including its exit status.
 */
export const StopContainers = operation({
  name: 'Docker.StopContainers',
  context: ({ ids }: StopContainersInput) => ({ ids }),

  process({ docker, ids }): Promise<ProcessOutcome> {
    return docker.command(['stop', ...ids]);
  },
});
