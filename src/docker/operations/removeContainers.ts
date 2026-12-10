import { operation, rejectTool } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';

type RemoveContainersInput = {
  docker: Pick<Docker, 'command'>;
  ids: string[];
  deadline?: number;
  // A container Docker could not be asked to remove counts as `refused`.
  bestEffort?: boolean;
  // The first container Docker refuses to remove rejects, and the rest are left.
  strict?: boolean;
  // The caller applies its own policy to a single removal.
  output?: 'outcome';
};

// `removing`: Docker is already removing it, as it does for a `--rm` container whose process was
// ended; it is going, and its name is free once it has gone.
type RemovalOutcome = { outcome: ProcessOutcome; missing: boolean };

type RemoveContainersOperation = {
  execute(
    input: RemoveContainersInput & { output: 'outcome'; bestEffort?: false },
  ): Promise<RemovalOutcome>;
  execute(input: RemoveContainersInput & { output: 'outcome' }): Promise<RemovalOutcome | null>;
  execute(input: RemoveContainersInput & { output?: undefined }): Promise<ContainerRemoval[]>;
};

export type ContainerRemoval = 'removed' | 'removing' | 'refused';

// What `docker rm` answers for a container it is already removing.
const alreadyRemoving = /removal of container .+ is already in progress/i;

/** Force-removes containers one by one in the given order.
 * @returns What became of each container, in the same order. With outcome output, all IDs are
 *   submitted together and the result preserves Docker's output or a best-effort refusal.
 * @error `docker_remove_failed`: with `strict`, Docker refused to remove a container.
 * @error `permission_denied`: with `strict`, Docker denied the removal.
 */
export const RemoveContainers = operation({
  name: 'Docker.RemoveContainers',
  context: ({ ids }: RemoveContainersInput) => ({ ids }),
  process,
}) as RemoveContainersOperation;

async function process(
  input: RemoveContainersInput,
): Promise<ContainerRemoval[] | RemovalOutcome | null> {
  const { ids, strict, output } = input;

  if (output === 'outcome') {
    const removed = await remove(input, ids);

    return removed
      ? { outcome: removed, missing: /No such container/i.test(removed.stderr) }
      : null;
  }

  const removals: ContainerRemoval[] = [];

  for (const id of ids) {
    const removed = await remove(input, [id]);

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

function remove({ docker, deadline, bestEffort }: RemoveContainersInput, ids: string[]) {
  const argv = ['rm', '--force', ...ids];

  return bestEffort ? tryCommand(docker, argv, deadline) : docker.command(argv, deadline);
}
