import { rejectWith, attempt } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

// A process can die after creating a name holder. Only these never-started, labelled containers
// of the selected Compose project are recovered; ordinary task containers belong to their runs.
// What could not be removed rejects with `cleanup_incomplete`; its fields add to the pending
// cleanup the report already holds.
export async function removeStandins(
  docker: Docker,
  project: string,
  report: Record<string, unknown>,
  deadline = Date.now() + 20000,
): Promise<void> {
  const pending: string[] = [];

  async function removeOne(id: string): Promise<string | null> {
    const inspected = await attempt(null, () => docker.inspect('container', id, deadline));

    if (!inspected.success) {
      return id;
    }

    const container = inspected.data;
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

    const removed = await attempt(null, () =>
      docker.command(['rm', '--force', containerId], deadline),
    );

    return removed.success && processSucceeded(removed.data)
      ? null
      : (container.Name ?? container.Id);
  }

  try {
    const listed = await attempt(null, () =>
      docker.command(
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
      ),
    );

    if (!listed.success || !processSucceeded(listed.data)) {
      pending.push(`com.docker.compose.project=${project},dev.ace.standin=true`);
    } else {
      for (const id of listed.data.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)) {
        const incomplete = await removeOne(id);

        if (incomplete) {
          pending.push(incomplete);
        }
      }
    }
  } catch {
    pending.push(`com.docker.compose.project=${project},dev.ace.standin=true`);
  }

  if (pending.length) {
    rejectWith('cleanup_incomplete', {
      cleanupComplete: false,
      cleanupPending: [...((report.cleanupPending as string[] | undefined) ?? []), ...pending],
    });
  }
}
