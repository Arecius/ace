import { operation } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { cleanupDeadline } from '@/tasks/lib/runState.ts';
import type { CleanupClock, RunNotes } from '@/tasks/runState.ts';
import { RemoveOwnedContainers } from '@/tasks/operations/removeOwnedContainers.ts';

type SweepContainersInput = {
  docker: Docker;
  composeProject: string;
  // The label values whose containers are looked for once more.
  labels: string[];
  cleanup: CleanupClock;
  // Where the removed containers and the labels left behind (`cleanupPending`) are reported.
  notes: RunNotes;
};

/**
 * Tasks.SweepContainers: looks once more for the containers of the given labels and removes them,
 * as `Tasks.RemoveOwnedContainers` does: what steps left behind after their own cleanup.
 *
 * @returns The labels whose containers could not all be listed or removed; each one is added to
 *   `cleanupPending` of the notes unless an entry there already names it.
 */
export const SweepContainers = operation({
  name: 'Tasks.SweepContainers',
  process,
});

async function process(input: SweepContainersInput): Promise<Set<string>> {
  const { docker, composeProject, labels, cleanup, notes } = input;
  const incomplete = new Set<string>();

  for (const label of labels) {
    let complete = false;

    try {
      complete = await RemoveOwnedContainers.execute({
        docker,
        composeProject,
        operationLabel: label,
        deadline: cleanupDeadline(cleanup, label),
        notes,
      });
    } catch {
      // Failed inspection cannot establish that cleanup finished.
    }

    if (!complete) {
      incomplete.add(label);
      const pending = (notes.cleanupPending as string[] | undefined) ?? [];

      if (!pending.some((name) => name.includes(label))) {
        notes.cleanupPending = [...pending, label];
      }
    }
  }

  return incomplete;
}
