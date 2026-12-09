import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import type { RunNotes } from '@/tasks/runState.ts';

type RemoveOwnedContainersInput = {
  docker: Docker;
  composeProject: string;
  // The label value of the step or run whose containers are removed.
  operationLabel: string;
  // The label's clean-up deadline.
  deadline: number;
  // Where each removed container is reported as it goes: shards that end at once add to the same
  // list, `removedContainers`.
  notes: RunNotes;
};

/**
 * Tasks.RemoveOwnedContainers: removes the containers that carry an operation's label and belong
 * to the derived project, and only those: the look a step takes after it ends.
 *
 * @returns Whether every container of the label could be listed and removed or is already being
 *   removed by Docker; the removed ones go in `removedContainers` of the notes as they go.
 */
export const RemoveOwnedContainers = operation({
  name: 'Tasks.RemoveOwnedContainers',
  context: ({ operationLabel }: RemoveOwnedContainersInput) => ({ operationLabel }),
  process,
});

async function process(input: RemoveOwnedContainersInput): Promise<boolean> {
  const { docker, composeProject, operationLabel, deadline, notes } = input;

  const ids = await ListContainerIdsByLabel.execute({
    docker,
    labels: [`dev.ace.operation=${operationLabel}`],
    deadline,
    bestEffort: true,
  });

  if (!ids) {
    return false;
  }

  // Shards that end at once add to the same list.
  const removed = (notes.removedContainers as string[] | undefined) ?? [];
  notes.removedContainers = removed;

  for (const id of ids) {
    const looked = await InspectContainer.execute({ docker, id, deadline, bestEffort: true });

    if (!looked) {
      return false;
    }

    const { inspection: inspected } = looked;
    const labels = inspected?.Config?.Labels ?? inspected?.Labels ?? {};

    if (
      labels['com.docker.compose.project'] === composeProject &&
      labels['dev.ace.operation'] === operationLabel
    ) {
      const containerId = inspected?.Id;

      if (!containerId) {
        return false;
      }

      const [removal] = await RemoveContainers.execute({
        docker,
        ids: [containerId],
        deadline,
        bestEffort: true,
      });

      // One Docker is already removing is left to it; a step's claim waits for its name.
      if (removal === 'refused') {
        return false;
      }

      if (removal === 'removed') {
        removed.push(id);
      }
    }
  }

  return true;
}
