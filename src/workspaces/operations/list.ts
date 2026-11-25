import { join } from '@std/path';
import { operation, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { createSelect } from '@/projects/operations/select.ts';

type ListInput = { directory: string };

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
export function createList({ inspection, trace }: { inspection: DockerInspection; trace: Trace }) {
  const Select = createSelect({ trace });

  return operation({
    name: 'Workspaces.List',
    trace,
    validate,

    async process(_input: ListInput, { manifest, folders }) {
      const entries: WorkspaceEntry[] = [];

      for (const { name, path } of folders) {
        const composeProject = await composeProjectName({
          project: manifest.project.id,
          workspace: name,
          folder: await canonical(path),
        });

        const containers = await attempt(null, () =>
          inspection.listByLabel('container', `com.docker.compose.project=${composeProject}`),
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
}
