import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { composeProjectName } from '@/workspaces/compose-name.ts';
import { createSelect } from '@/workspaces/operations/derive.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/workspaces/marker.ts';

type ListInput = { directory: string };

export type WorkspaceEntry = {
  name: string;
  path: string;
  // `unknown` when Docker could not be asked.
  stack: 'running' | 'stopped' | 'none' | 'unknown';
};

// `default` plus the named workspaces found next to the project, each with what Docker holds.
export function createList({ inspection, trace }: { inspection: DockerInspection; trace: Trace }) {
  const Select = createSelect({ trace });

  return operation<ListInput, WorkspaceEntry[]>('Workspaces.List', trace, async (input) => {
    const selected = await Select.execute({ directory: input.directory });

    if (!selected.success) {
      return selected;
    }

    const { manifest, projectRoot } = selected.data;
    const named = await listNamedWorkspaces({ manifest, projectRoot });

    if (!named.success) {
      return named;
    }

    const folders = [
      { name: 'default', path: projectRoot },
      ...named.data.map((name) => ({
        name,
        path: join(workspacesRoot(manifest, projectRoot), name),
      })),
    ];

    const entries: WorkspaceEntry[] = [];

    for (const { name, path } of folders) {
      const composeProject = await composeProjectName({
        project: manifest.project.id,
        workspace: name,
        folder: await canonical(path),
      });

      if (!composeProject.success) {
        return composeProject;
      }

      const containers = await inspection.listByLabel(
        'container',
        `com.docker.compose.project=${composeProject.data}`,
      );

      let stack: WorkspaceEntry['stack'] = 'unknown';

      if (containers.success) {
        stack = 'none';

        if (containers.data.length) {
          stack = containers.data.some((container) => container.State?.Status === 'running')
            ? 'running'
            : 'stopped';
        }
      }

      entries.push({ name, path, stack });
    }

    return succeed(entries);
  });
}
