import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { removing } from '@/tasks/lib/removal.ts';
import type { RunNotes } from '@/tasks/lib/runState.ts';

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
  const filter = `label=dev.ace.operation=${operationLabel}`;
  const listed = await tryCommand(docker, ['ps', '--all', '--quiet', '--filter', filter], deadline);

  if (!listed || !processSucceeded(listed)) {
    return false;
  }

  const ids = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // Shards that end at once add to the same list.
  const removed = (notes.removedContainers as string[] | undefined) ?? [];
  notes.removedContainers = removed;

  for (const id of ids) {
    const looked = await tryInspect(docker, 'container', id, deadline);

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

      const removal = await tryCommand(docker, ['rm', '--force', containerId], deadline);

      if (!removal) {
        return false;
      }

      const done = processSucceeded(removal);

      // One Docker is already removing is left to it; a step's claim waits for its name.
      if (!done && !removing.test(removal.stderr)) {
        return false;
      }

      if (done) {
        removed.push(id);
      }
    }
  }

  return true;
}
