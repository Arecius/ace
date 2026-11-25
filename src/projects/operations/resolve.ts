import { dirname, join } from '@std/path';
import { operation, reject, type Executable } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
import type { Trace } from '@/core/trace.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { createLoad, type LoadInput } from '@/projects/operations/load.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { composeProjectName } from '@/projects/compose-name.ts';
import { workspaceDefinitionDirectory } from '@/projects/definition-files.ts';
import { readWorkspaceMarker, type WorkspaceMarker } from '@/projects/marker.ts';

type ResolveInput = { directory: string };

export type ResolveOutput = {
  project: Project;
  manifest: Manifest;
  projectRoot: string;
  workspaceName: string;
  workspaceRoot: string;
  composeProject: string;
};

type Located = { marker: WorkspaceMarker | null; folder: string } | null;

/**
 * Projects.Resolve: the project and the workspace a directory belongs to.
 *
 * @returns The project, its root, the workspace's name and root, and its Compose project name.
 * @error `directory_required`: no directory was given.
 * @error `project_required`: no ace.yaml at or above the directory, or the workspace's project has
 *   none.
 * @error `workspace_marker_invalid`: a workspace marker on the way up cannot be used.
 * @error `workspace_project_mismatch`: the marker names another project than the ace.yaml.
 * @error `permission_required`: a folder or file on the way cannot be read.
 * @error `workspace_resolution_failed`: the system refused a read for another reason.
 * @error `project_name_invalid`, `workspace_name_invalid`: an empty name reached the Compose name.
 * @error The identifiers of `Projects.Load`, when the ace.yaml cannot be used.
 */
export function createResolve({ trace }: { trace: Trace }) {
  const Load = createLoad({ trace });

  return operation({
    name: 'Projects.Resolve',
    trace,
    validate,

    async process(_input: ResolveInput, resolved): Promise<ResolveOutput> {
      const { project, projectRoot, workspaceName, workspaceRoot } = resolved;
      const { manifest } = project;

      const composeProject = await composeProjectName({
        project: manifest.project.id,
        workspace: workspaceName,
        folder: workspaceRoot,
      });

      return { project, manifest, projectRoot, workspaceName, workspaceRoot, composeProject };
    },
  });

  async function validate(input: ResolveInput) {
    if (!input.directory) {
      return reject('directory_required');
    }

    try {
      const located = await locate(await canonical(input.directory));

      if (!located) {
        return reject('project_required');
      }

      const { marker } = located;
      const workspaceName = marker?.workspace ?? 'default';
      const workspaceRoot = located.folder;
      const projectRoot = marker?.primaryRoot ?? workspaceRoot;

      const project = marker
        ? await loadWorkspaceProject({ Load, workspaceRoot, projectRoot })
        : await Load.execute({ manifestFile: join(workspaceRoot, 'ace.yaml') });

      if (marker && marker.project !== project.manifest.project.id) {
        return reject('workspace_project_mismatch');
      }

      return { project, projectRoot, workspaceName, workspaceRoot };
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) {
        return reject('permission_required');
      }

      if (isSystemError(error)) {
        return reject('workspace_resolution_failed');
      }

      throw error;
    }
  }
}

// Walks up one folder at a time. The first folder holding a workspace marker is a named workspace
// rooted there; failing that, the first holding an ace.yaml is the default workspace of the
// project rooted there. A marker and an ace.yaml in the same folder make a named workspace.
async function locate(directory: string): Promise<Located> {
  let folder = directory;

  while (folder) {
    const marker = await readWorkspaceMarker(folder);

    if (marker) {
      return { marker, folder };
    }

    if (await exists(join(folder, 'ace.yaml'))) {
      return { marker: null, folder };
    }

    const parent = dirname(folder);

    if (parent === folder) {
      return null;
    }

    folder = parent;
  }

  return null;
}

// A named workspace reads its own ace.yaml when it has one (the worktree of a monorepo carries it),
// otherwise the primary's; either way every relative path resolves against the workspace folder.
async function loadWorkspaceProject({
  Load,
  workspaceRoot,
  projectRoot,
}: {
  Load: Executable<LoadInput, Project>;
  workspaceRoot: string;
  projectRoot: string;
}): Promise<Project> {
  const own = join(workspaceRoot, 'ace.yaml');

  if (await exists(own)) {
    return Load.execute({ manifestFile: own });
  }

  const primary = join(projectRoot, 'ace.yaml');

  if (!(await exists(primary))) {
    return reject('project_required');
  }

  const primaryProject = await Load.execute({ manifestFile: primary });

  const directory = workspaceDefinitionDirectory({
    manifest: primaryProject.manifest,
    projectRoot,
    workspaceRoot,
  });

  const inside = join(directory, 'ace.yaml');

  return Load.execute({
    manifestFile: (await exists(inside)) ? inside : primary,
    definitionDirectory: directory,
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}
