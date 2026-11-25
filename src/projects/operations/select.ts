import { join } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { createResolve, type ResolveOutput } from '@/projects/operations/resolve.ts';

export type SelectInput = {
  directory: string;
  // `default` or a named workspace of the same project; absent means the one the directory is in.
  workspace?: string;
};

/**
 * Workspaces.Select: the workspace a directory belongs to, or the named one of the same project;
 * no Docker involved.
 *
 * @returns What `Workspaces.Resolve` gives for the selected workspace.
 * @error `directory_required`: no directory was given.
 * @error `workspace_not_found`: the project has no workspace of that name.
 * @error `permission_required`, `workspace_marker_invalid`: the folder of the named workspaces
 *   cannot be read.
 * @error The identifiers of `Workspaces.Resolve`.
 */
export function createSelect({ trace }: { trace: Trace }) {
  const Resolve = createResolve({ trace });

  return operation({
    name: 'Workspaces.Select',
    trace,
    validate,

    process(_input: SelectInput, { resolved, folder }): ResolveOutput | Promise<ResolveOutput> {
      return folder ? Resolve.execute({ directory: folder }) : resolved;
    },
  });

  // `folder` is where the selected workspace lives when it is not the one the directory is in.
  async function validate({ directory, workspace }: SelectInput) {
    if (!directory) {
      return reject('directory_required');
    }

    const resolved = await Resolve.execute({ directory });

    if (!workspace || workspace === resolved.workspaceName) {
      return { resolved, folder: null };
    }

    const { manifest, projectRoot } = resolved;

    if (workspace === 'default') {
      return { resolved, folder: projectRoot };
    }

    const named = await listNamedWorkspaces({ manifest, projectRoot });

    if (!named.includes(workspace)) {
      return reject('workspace_not_found');
    }

    return { resolved, folder: join(workspacesRoot(manifest, projectRoot), workspace) };
  }
}
