// Removal of the containers that carry an operation's label and belong to the derived project:
// the look a step takes after it ends, and the sweep that looks once more.
import { attempt } from '@/core/operation.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { cleanupDeadline, type RunState } from '@/tasks/lib/run-state.ts';

// What `docker rm` answers for a container Docker is already removing, as it does for a `--rm`
// container whose task was ended: it is going, and its name is free once it has gone.
export const removing = /removal of container .+ is already in progress/i;

export const pause = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

// Removes only containers that carry this operation's label and belong to the derived project.
export async function removeOwnedContainers(
  state: RunState,
  composeProject: string,
  operationLabel: string,
): Promise<boolean> {
  const { report } = state;
  const deadline = cleanupDeadline(state, operationLabel);
  const filter = `label=dev.ace.operation=${operationLabel}`;

  const listed = await attempt(null, () =>
    state.cleanupDocker.command(['ps', '--all', '--quiet', '--filter', filter], deadline),
  );

  if (!listed.success || !processSucceeded(listed.data)) {
    return false;
  }

  const ids = listed.data.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  // Shards that end at once add to the same list.
  const removed = (report.removedContainers as string[] | undefined) ?? [];
  report.removedContainers = removed;

  for (const id of ids) {
    const inspected = await attempt(null, () =>
      state.cleanupDocker.inspect('container', id, deadline),
    );

    if (!inspected.success) {
      return false;
    }

    const labels = inspected.data?.Config?.Labels ?? inspected.data?.Labels ?? {};

    if (
      labels['com.docker.compose.project'] === composeProject &&
      labels['dev.ace.operation'] === operationLabel
    ) {
      const containerId = inspected.data?.Id;

      if (!containerId) {
        return false;
      }

      const removal = await attempt(null, () =>
        state.cleanupDocker.command(['rm', '--force', containerId], deadline),
      );

      if (!removal.success) {
        return false;
      }

      const done = processSucceeded(removal.data);

      // One Docker is already removing is left to it; a step's claim waits for its name.
      if (!done && !removing.test(removal.data.stderr)) {
        return false;
      }

      if (done) {
        removed.push(id);
      }
    }
  }

  return true;
}

// Looks once more for containers of the given labels and removes them, as removeOwnedContainers
// does: what a step left behind after its own cleanup. Answers the labels whose containers could
// not all be listed or removed.
export async function sweep(
  state: RunState,
  composeProject: string,
  labels: string[],
): Promise<Set<string>> {
  const { report } = state;
  const incomplete = new Set<string>();

  for (const label of labels) {
    let complete = false;

    try {
      complete = await removeOwnedContainers(state, composeProject, label);
    } catch {
      // Failed inspection cannot establish that cleanup finished.
    }

    if (!complete) {
      incomplete.add(label);
      const pending = (report.cleanupPending as string[] | undefined) ?? [];

      if (!pending.some((name) => name.includes(label))) {
        report.cleanupPending = [...pending, label];
      }
    }
  }

  return incomplete;
}
