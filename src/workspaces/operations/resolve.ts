import { dirname, join } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { composeProjectName } from '@/workspaces/compose-name.ts';
import { workspaceDefinitionDirectory } from '@/workspaces/definition-files.ts';
import { readWorkspaceMarker, type WorkspaceMarker } from '@/workspaces/marker.ts';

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

function validate({ directory }: ResolveInput): string[] {
  return directory ? [] : ['directory_required'];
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

// Walks up one folder at a time. The first folder holding a workspace marker is a named workspace
// rooted there; failing that, the first holding an ace.yaml is the default workspace of the
// project rooted there. A marker and an ace.yaml in the same folder make a named workspace.
async function locate(directory: string): Promise<{ failure: string } | { located: Located }> {
  let folder = directory;

  while (folder) {
    const marker = await readWorkspaceMarker(folder);

    if (!marker.success) {
      return { failure: marker.errors[0] };
    }

    if (marker.data) {
      return { located: { marker: marker.data, folder } };
    }

    if (await exists(join(folder, 'ace.yaml'))) {
      return { located: { marker: null, folder } };
    }

    const parent = dirname(folder);

    if (parent === folder) {
      return { located: null };
    }

    folder = parent;
  }

  return { located: null };
}

// A named workspace reads its own ace.yaml when it has one (the worktree of a monorepo carries it),
// otherwise the primary's; either way every relative path resolves against the workspace folder.
async function loadWorkspaceProject({
  workspaceRoot,
  projectRoot,
}: {
  workspaceRoot: string;
  projectRoot: string;
}): Promise<OperationResult<Project>> {
  const own = join(workspaceRoot, 'ace.yaml');

  if (await exists(own)) {
    return loadProject(own);
  }

  const primary = join(projectRoot, 'ace.yaml');

  if (!(await exists(primary))) {
    return fail('project_required');
  }

  const primaryProject = await loadProject(primary);

  if (!primaryProject.success) {
    return primaryProject;
  }

  const directory = workspaceDefinitionDirectory({
    manifest: primaryProject.data.manifest,
    projectRoot,
    workspaceRoot,
  });

  const inside = join(directory, 'ace.yaml');

  return loadProject((await exists(inside)) ? inside : primary, directory);
}

export function createResolve({ trace }: { trace: Trace }) {
  return operation<ResolveInput, ResolveOutput>('Workspaces.Resolve', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    try {
      const directory = await canonical(input.directory);
      const found = await locate(directory);

      if ('failure' in found) {
        return fail(found.failure);
      }

      const { located } = found;

      if (!located) {
        return fail('project_required');
      }

      const { marker } = located;
      const workspaceName = marker?.workspace ?? 'default';
      const workspaceRoot = located.folder;
      const projectRoot = marker?.primaryRoot ?? workspaceRoot;

      const project = marker
        ? await loadWorkspaceProject({ workspaceRoot, projectRoot })
        : await loadProject(join(workspaceRoot, 'ace.yaml'));

      if (!project.success) {
        return project;
      }

      const { manifest } = project.data;

      if (marker && marker.project !== manifest.project.id) {
        return fail('workspace_project_mismatch');
      }

      const composeProject = await composeProjectName({
        project: manifest.project.id,
        workspace: workspaceName,
        folder: workspaceRoot,
      });

      if (!composeProject.success) {
        return composeProject;
      }

      return succeed({
        project: project.data,
        manifest,
        projectRoot,
        workspaceName,
        workspaceRoot,
        composeProject: composeProject.data,
      });
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) {
        return fail('permission_required');
      }

      if (isSystemError(error)) {
        return fail('workspace_resolution_failed');
      }

      throw error;
    }
  });
}
