import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type FetchContainerMountsInput = {
  docker: Pick<Docker, 'command'>;
  id: string;
  bestEffort?: boolean;
  deadline?: number;
};

type ContainerMount = { type: string; source: string; writable: boolean };

/** Reads only the mount table of a container.
 * @returns Its mounts, or null when Docker refused the inspection or a best-effort command could not run.
 */
export const FetchContainerMounts = operation({
  name: 'Docker.FetchContainerMounts',
  context: ({ id }: FetchContainerMountsInput) => ({ id }),
  validate,

  process(_input, mounts): ContainerMount[] | null {
    return mounts;
  },
});

async function validate({ docker, id, bestEffort, deadline }: FetchContainerMountsInput) {
  const argv = ['inspect', '--format', '{{json .Mounts}}', id];

  const outcome = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!outcome || !processSucceeded(outcome)) {
    return null;
  }

  const mounts = JSON.parse(outcome.stdout) as { Type: string; Source: string; RW: boolean }[];

  return mounts.map(({ Type, Source, RW }) => ({ type: Type, source: Source, writable: RW }));
}
