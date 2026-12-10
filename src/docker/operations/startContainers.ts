import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type StartContainersInput = { docker: Pick<Docker, 'command'>; ids: string[] };

/** Tries to start the given containers together.
 * @returns Whether Docker accepted the start command.
 */
export const StartContainers = operation({
  name: 'Docker.StartContainers',
  context: ({ ids }: StartContainersInput) => ({ ids }),

  async process({ docker, ids }) {
    const started = await tryCommand(docker, ['start', ...ids]);

    return started !== null && processSucceeded(started);
  },
});
