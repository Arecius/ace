import { operation, rejectWith } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { ListContainerIdsByLabel } from '@/docker/operations/listContainerIdsByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { operationContainerLabels } from '@/runs/lib/labels.ts';
import { recordFile } from '@/runs/lib/records.ts';
import { deadOwner } from '@/runs/queries/deadOwner.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';

type RecoverInput = {
  docker: Docker;
  project: string;
  // The pending cleanup the caller already holds, which a `cleanup_incomplete` adds to.
  earlier: string[];
};

type Recovered = { incomplete: string | null; owner: string | null };

/**
 * Runs.Recover: removes the containers of the project's runs whose owner has ended, then the
 * sockets and records of those owners. A container whose owner may still live stays.
 *
 * @returns Nothing once everything a dead run left is gone.
 * @error `cleanup_incomplete`: a container could not be listed or removed; the fields
 *   `cleanupComplete` and `cleanupPending` (`earlier` and what is left) say which.
 */
export const Recover = operation({
  name: 'Runs.Recover',
  process,
});

async function process({ docker, project, earlier }: RecoverInput): Promise<void> {
  const deadline = Date.now() + 20000;

  const ids = await ListContainerIdsByLabel.execute({
    docker,
    labels: operationContainerLabels(project),
    deadline,
    bestEffort: true,
  });

  const pending: string[] = [];
  const owners = new Set<string>();

  if (!ids) {
    pending.push(project);
  } else {
    for (const id of ids) {
      const recovered = await recoverOne(docker, project, id, deadline);

      if (recovered.incomplete) {
        pending.push(recovered.incomplete);
      }

      if (recovered.owner) {
        owners.add(recovered.owner);
      }
    }
  }

  if (pending.length) {
    rejectWith('cleanup_incomplete', {
      cleanupComplete: false,
      cleanupPending: [...earlier, ...pending],
    });
  }

  for (const owner of owners) {
    await Deno.remove(recordFile(owner)).catch(() => {});
    await Deno.remove(recordFile(owner, project)).catch(() => {});
    await Deno.remove(owner).catch(() => {});
  }
}

// Removes the container of a run whose owner is dead: `incomplete` says what is left of it, and
// `owner` the dead owner whose records go once everything is removed.
async function recoverOne(
  docker: Docker,
  project: string,
  id: string,
  deadline: number,
): Promise<Recovered> {
  const inspected = await InspectContainer.execute({ docker, id, deadline, bestEffort: true });

  if (!inspected) {
    return unfinished(id);
  }

  const container = inspected.inspection;
  const labels = container?.Config?.Labels ?? {};
  const owner = labels['dev.ace.owner'];
  const run = labels['dev.ace.operation'];

  if (
    !container?.Id ||
    labels['com.docker.compose.project'] !== project ||
    !run ||
    !owner ||
    !(await deadOwner(owner, await FetchFolder.execute({})))
  ) {
    return unfinished(null);
  }

  // Re-inspect the immutable ID immediately before removal, just as the run's final sweep does.
  const containerId = container.Id;

  const verified = await InspectContainer.execute({
    docker,
    id: containerId,
    deadline,
    bestEffort: true,
  });

  if (!verified) {
    return unfinished(container.Id);
  }

  const current = verified.inspection;
  const currentLabels = current?.Config?.Labels ?? {};

  if (!current) {
    return unfinished(null);
  }

  if (
    current.Id !== container.Id ||
    currentLabels['com.docker.compose.project'] !== project ||
    currentLabels['dev.ace.operation'] !== run ||
    currentLabels['dev.ace.owner'] !== owner
  ) {
    return unfinished(null);
  }

  const currentId = current.Id;

  const [removed] = await RemoveContainers.execute({
    docker,
    ids: [currentId],
    deadline,
    bestEffort: true,
  });

  if (removed !== 'removed') {
    return unfinished(current.Name ?? current.Id);
  }

  return { incomplete: null, owner };
}

// A container that stays, or that is none of this cleanup's business, when `incomplete` is null.
function unfinished(incomplete: string | null): Recovered {
  return { incomplete, owner: null };
}
