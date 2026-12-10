import { operation, reject } from '@/core/operation.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { listNamedWorkspaces } from '@/workspaces/queries/listNamedWorkspaces.ts';
import { workspaceFolder } from '@/workspaces/queries/workspaceFolder.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';
import { Resolve } from '@/workspaces/operations/resolve.ts';
import type { ResolvedWorkspace } from '@/projects/schemas.ts';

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
export const Select = operation({
  name: 'Workspaces.Select',
  validate,

  process,
});

async function validate({ directory, workspace }: SelectInput) {
  if (!directory) {
    return reject('directory_required');
  }

  const resolved = await Resolve.execute({ directory });

  if (!workspace || workspace === resolved.workspaceName) {
    return { resolved, folder: null, workspace };
  }

  const { manifest, projectRoot } = resolved;

  if (workspace === 'default') {
    return { resolved, folder: projectRoot, workspace };
  }

  const named = await listNamedWorkspaces({ manifest, projectRoot });

  if (!named.includes(workspace)) {
    return reject('workspace_not_found');
  }

  const root = await workspacesRoot(manifest, projectRoot);
  const { projectPath } = await checkoutOf(manifest, projectRoot);

  return { resolved, folder: await workspaceFolder(root, workspace, projectPath), workspace };
}

function process(
  _input: SelectInput,
  { resolved, folder, workspace }: Awaited<ReturnType<typeof validate>>,
): ResolvedWorkspace | Promise<ResolvedWorkspace> {
  if (!folder) {
    return resolved;
  }

  const { projectRoot } = resolved;

  return folder === projectRoot
    ? Resolve.execute({ directory: folder })
    : Resolve.execute({ directory: folder, primaryRoot: projectRoot, workspace });
}

// `folder` is where the selected workspace lives when it is not the one the directory is in.
