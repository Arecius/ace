import { join } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { workspacesRoot } from '@/projects/marker.ts';
import { listNamedWorkspaces } from '@/projects/namedWorkspaces.ts';
import { Resolve, type ResolveOutput } from '@/projects/operations/resolve.ts';

export type SelectInput = {
  directory: string;
  // `default` or a named workspace of the same project; absent means the one the directory is in.
  workspace?: string;
};

/**
 * Projects.Select: the workspace a directory belongs to, or the named one of the same project;
 * no Docker involved.
 *
 * @returns What `Projects.Resolve` gives for the selected workspace.
 * @error `directory_required`: no directory was given.
 * @error `workspace_not_found`: the project has no workspace of that name.
 * @error `permission_required`, `workspace_marker_invalid`: the folder of the named workspaces
 *   cannot be read.
 * @error The identifiers of `Projects.Resolve`.
 */
export const Select = operation({
  name: 'Projects.Select',
  validate,

  process,
});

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

  return { resolved, folder: join(await workspacesRoot(manifest, projectRoot), workspace) };
}

function process(
  _input: SelectInput,
  { resolved, folder }: Awaited<ReturnType<typeof validate>>,
): ResolveOutput | Promise<ResolveOutput> {
  if (!folder) {
    return resolved;
  }

  const { projectRoot } = resolved;

  return Resolve.execute({
    directory: folder,
    primaryRoot: folder === projectRoot ? undefined : projectRoot,
  });
}

// `folder` is where the selected workspace lives when it is not the one the directory is in.
