import { join } from '@std/path';
import { operation, Rejection } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { Select } from '@/projects/operations/select.ts';

type ListInput = { inspection: DockerInspection; directory: string };

export type WorkspaceEntry = {
  name: string;
  path: string;
  // `unknown` when Docker could not be asked.
  stack: 'running' | 'stopped' | 'none' | 'unknown';
};

/**
 * Workspaces.List: `default` plus the named workspaces found next to the project, each with what
 * Docker holds. It raises no identifier of its own: a refusal of the project selection, of the
 * workspace listing or of a stack's name passes through.
 *
 * @returns One entry per workspace, `default` first.
 */
export const List = operation({
  name: 'Workspaces.List',
  validate,

  async process({ inspection }: ListInput, { manifest, folders }) {
    const entries: WorkspaceEntry[] = [];

    for (const { name, path } of folders) {
      const composeProject = await composeProjectName({
        project: manifest.project.id,
        workspace: name,
        folder: await canonical(path),
      });

      const containers = await containersOf(inspection, composeProject);

      let stack: WorkspaceEntry['stack'] = 'unknown';

      if (containers) {
        stack = 'none';

        if (containers.length) {
          stack = containers.some((container) => container.State?.Status === 'running')
            ? 'running'
            : 'stopped';
        }
      }

      entries.push({ name, path, stack });
    }

    return entries;
  },
});

async function validate({ directory }: ListInput) {
  const { manifest, projectRoot } = await Select.execute({ directory });
  const named = await listNamedWorkspaces({ manifest, projectRoot });

  const folders = [
    { name: 'default', path: projectRoot },
    ...named.map((name) => ({ name, path: join(workspacesRoot(manifest, projectRoot), name) })),
  ];

  return { manifest, folders };
}

// The containers of a stack; null when Docker could not be asked.
async function containersOf(inspection: DockerInspection, composeProject: string) {
  try {
    return await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}
