import { rejectWith } from '@/core/operation.ts';
import { type Docker, tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { outputLines } from '@/stacks/lib/outputLines.ts';

// A process can die after creating a name holder. Only these never-started, labelled containers
// of the selected Compose project are recovered; ordinary task containers belong to their runs.
// What could not be removed rejects with `cleanup_incomplete`; its fields add to the pending
// cleanup the caller already holds (`earlier`).
export async function removeStandins(
  docker: Docker,
  project: string,
  earlier: string[],
  deadline = Date.now() + 20000,
): Promise<void> {
  const pending = await removeLabelled(docker, project, deadline);

  if (pending.length) {
    rejectWith('cleanup_incomplete', {
      cleanupComplete: false,
      cleanupPending: [...earlier, ...pending],
    });
  }
}

// What is left of the project's stand-ins: the ones that could not be removed or, when they could
// not even be listed, the label that finds them.
async function removeLabelled(
  docker: Docker,
  project: string,
  deadline: number,
): Promise<string[]> {
  const labels = `com.docker.compose.project=${project},dev.ace.standin=true`;
  const pending: string[] = [];

  try {
    const listed = await tryCommand(
      docker,
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${project}`,
        '--filter',
        'label=dev.ace.standin=true',
      ],
      deadline,
    );

    if (!listed || !processSucceeded(listed)) {
      pending.push(labels);
    } else {
      for (const id of outputLines(listed.stdout)) {
        const incomplete = await removeOne(docker, project, id, deadline);

        if (incomplete) {
          pending.push(incomplete);
        }
      }
    }
  } catch {
    pending.push(labels);
  }

  return pending;
}

// Null when the stand-in is gone or was not one; otherwise what is left of it.
async function removeOne(
  docker: Docker,
  project: string,
  id: string,
  deadline: number,
): Promise<string | null> {
  const inspected = await tryInspect(docker, 'container', id, deadline);

  if (!inspected) {
    return id;
  }

  const container = inspected.inspection;
  const labels = container?.Config?.Labels ?? {};

  if (
    labels['com.docker.compose.project'] !== project ||
    labels['dev.ace.standin'] !== 'true' ||
    !labels['dev.ace.operation']
  ) {
    return null;
  }

  if (!container?.Id) {
    return id;
  }

  const containerId = container.Id;

  const removed = await tryCommand(docker, ['rm', '--force', containerId], deadline);

  return removed && processSucceeded(removed) ? null : (container.Name ?? container.Id);
}
