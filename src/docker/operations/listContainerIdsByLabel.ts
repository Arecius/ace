import { operation, rejectTool } from '@/core/operation.ts';
import { outputLines } from '@/core/outputLines.ts';
import { type Docker, tryCommand } from '@/docker/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

type ListContainerIdsByLabelInput = {
  docker: Pick<Docker, 'command'>;
  // Each a label filter (`key` or `key=value`); a container must carry all of them.
  labels: string[];
  deadline?: number;
  // Lives with a listing Docker could not run or refused: the result is then null.
  bestEffort?: boolean;
};

/** Finds the containers, running or stopped, that carry every given label.
 * @returns The container IDs; null with `bestEffort` when Docker could not run or refused the
 *   listing.
 * @error `docker_inspect_failed`: Docker refused the listing.
 * @error `permission_denied`: Docker denied the listing.
 */
export const ListContainerIdsByLabel = operation({
  name: 'Docker.ListContainerIdsByLabel',
  context: ({ labels }: ListContainerIdsByLabelInput) => ({ labels }),
  validate,

  process(_input, ids) {
    return ids;
  },
});

async function validate(input: ListContainerIdsByLabelInput): Promise<string[] | null> {
  const { docker, labels, deadline, bestEffort = false } = input;

  const argv = [
    'ps',
    '--all',
    '--quiet',
    ...labels.flatMap((label) => ['--filter', `label=${label}`]),
  ];

  const listed = bestEffort
    ? await tryCommand(docker, argv, deadline)
    : await docker.command(argv, deadline);

  if (!listed) {
    return null;
  }

  if (!processSucceeded(listed)) {
    return bestEffort ? null : rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return outputLines(listed.stdout);
}
