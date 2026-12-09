import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

type RemoveContainersInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  deadline?: number;
  // A container Docker could not be asked to remove counts as `refused`.
  bestEffort?: boolean;
  // The first container Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
};

// `removing`: Docker is already removing it, as it does for a `--rm` container whose process was
// ended; it is going, and its name is free once it has gone.
export type ContainerRemoval = 'removed' | 'removing' | 'refused';

// What `docker rm` answers for a container it is already removing.
const alreadyRemoving = /removal of container .+ is already in progress/i;

/** Force-removes containers one by one in the given order.
 * @returns What became of each container, in the same order.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove a container.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveContainers = operation({
  name: 'Docker.RemoveContainers',
  context: ({ ids }: RemoveContainersInput) => ({ ids }),
  process,
});

async function process(input: RemoveContainersInput): Promise<ContainerRemoval[]> {
  const { docker, ids, deadline, bestEffort = false, strict = false } = input;
  const removals: ContainerRemoval[] = [];

  for (const id of ids) {
    const argv = ['rm', '--force', id];

    const removed = bestEffort
      ? await tryCommand(docker, argv, deadline)
      : await docker.command(argv, deadline);

    if (removed && !processSucceeded(removed) && strict) {
      rejectTool('docker', 'docker_remove_failed', removed);
    }

    if (!removed) {
      removals.push('refused');
    } else if (processSucceeded(removed)) {
      removals.push('removed');
    } else {
      removals.push(alreadyRemoving.test(removed.stderr) ? 'removing' : 'refused');
    }
  }

  return removals;
}
