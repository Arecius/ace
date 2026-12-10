import { basename, dirname, join, resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import { canonical, linksOut, reachableStrictly } from '@/infrastructure/paths.ts';
import { Load } from '@/projects/operations/load.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import {
  checkoutAnchor,
  upFrom,
  usesOwnCheckout,
  withOwnCheckout,
} from '@/projects/lib/ownCheckout.ts';
import { worktreeTop } from '@/projects/queries/worktreeTop.ts';
import { workspaceDefinitionDirectory } from '@/projects/lib/workspaceDefinitionDirectory.ts';
import { readWorkspaceMarker } from '@/projects/queries/readWorkspaceMarker.ts';
import { lostWorkspaceAt } from '@/projects/queries/lostWorkspaceAt.ts';
import { manifestIn } from '@/projects/queries/manifestIn.ts';
import { worktreeWorkspaceAt } from '@/projects/queries/worktreeWorkspaceAt.ts';

type ResolveInput = {
  directory: string;
  // When `directory` is the folder of a named workspace already found: its main checkout, and the
  // workspace's name.
  primaryRoot?: string;
  workspace?: string;
};

export type ResolveOutput = {
  project: Project;
  manifest: Manifest;
  projectRoot: string;
  workspaceName: string;
  // The project's folder in the workspace.
  workspaceRoot: string;
  composeProject: string;
  repositoryRoots: string[];
};

// What `Projects.Resolve` gives: that, and where the project is in its repository and workspace.
export type ResolvedWorkspace = ResolveOutput & {
  // The folder of the project's ace.yaml from the top of its repository; `''` at the top, and for a
  // project that is not its own checkout.
  projectPath: string;
  // The workspace's folder: the top of its worktree, which holds `workspaceRoot`; the same folder
  // when `projectPath` is `''`.
  worktreeRoot: string;
};

type Located = {
  workspaceName: string;
  workspaceRoot: string;
  // Where a named workspace's `.git` is, which makes it a worktree.
  worktreeRoot: string;
  projectRoot: string;
  // The project a named workspace is of, to be the one its definition names; null when unknown.
  project: string | null;
};

/**
 * Projects.Resolve: the project and the workspace a directory belongs to. A named workspace is one
 * Git links to a checkout from its workspaces folder, or a folder with a workspace marker.
 *
 * @returns The project and workspace, the Compose project name and the stack's repository roots.
 * @error `directory_required`: no directory was given.
 * @error `project_required`: no ace.yaml at or above the directory, or the workspace's project has
 *   none.
 * @error `workspace_marker_invalid`: a workspace marker on the way up cannot be used.
 * @error `workspace_project_mismatch`: the workspace's ace.yaml names another project than its
 *   main checkout or marker.
 * @error `workspace_link_broken`: the folder is a workspace Git does not link to its checkout.
 * @error `permission_required`: a folder or file on the way cannot be read.
 * @error `workspace_resolution_failed`: the system refused a read for another reason.
 * @error `project_name_invalid`, `workspace_name_invalid`: an empty name reached the Compose name.
 * @error The identifiers of `Projects.Load`, when the ace.yaml cannot be used.
 */
export const Resolve = operation({
  name: 'Projects.Resolve',
  validate,

  process,
});

async function validate(input: ResolveInput) {
  if (!input.directory) {
    return reject('directory_required');
  }

  try {
    const directory = await canonical(input.directory);

    const located = input.primaryRoot
      ? await named(directory, input.primaryRoot, input.workspace)
      : await locate(directory);

    if (!located) {
      return reject('project_required');
    }

    const { workspaceName, workspaceRoot, projectRoot } = located;

    const worktree = workspaceName !== 'default' && (await isWorktree(located.worktreeRoot));

    const project =
      workspaceName === 'default'
        ? await asDefault(
            await Load.execute({ manifestFile: join(workspaceRoot, 'ace.yaml') }),
            projectRoot,
          )
        : await asWorktree(
            await loadWorkspaceProject({ workspaceRoot, projectRoot, worktree }),
            worktree,
          );

    if (located.project && located.project !== project.manifest.project.id) {
      return reject('workspace_project_mismatch');
    }

    const projectPath = usesOwnCheckout(project.manifest)
      ? (await checkoutOf(project.manifest, projectRoot)).projectPath
      : '';

    const worktreeRoot = upFrom(workspaceRoot, projectPath);

    return { project, projectRoot, projectPath, workspaceName, workspaceRoot, worktreeRoot };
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

async function process(
  _input: ResolveInput,
  resolved: Awaited<ReturnType<typeof validate>>,
): Promise<ResolvedWorkspace> {
  const { project, projectRoot, projectPath, workspaceName, workspaceRoot, worktreeRoot } =
    resolved;

  const { manifest } = project;

  const composeProject = await composeProjectName({
    project: manifest.project.id,
    workspace: workspaceName,
    folder: workspaceRoot,
  });

  // Compose's project directory can lie in a different checkout than ace.yaml.
  const stackPath =
    project.root === projectRoot
      ? projectPath
      : (await checkoutOf(manifest, project.root)).projectPath;

  const anchor = stackPath ? checkoutAnchor(manifest, project.root, stackPath) : project.root;

  const repositoryRoots = Object.values(manifest.repositories).map(({ path }) =>
    resolve(anchor, path),
  );

  return {
    project,
    manifest,
    projectRoot,
    projectPath,
    workspaceName,
    workspaceRoot,
    worktreeRoot,
    composeProject,
    repositoryRoots,
  };
}

// The workspace in a folder of a checkout's workspaces folder: the project's folder in it, below
// the top of its worktree for a project below the top of its repository.
async function named(folder: string, primaryRoot: string, workspace?: string): Promise<Located> {
  const projectRoot = await canonical(primaryRoot);
  const manifest = await manifestIn(projectRoot);
  const workspaceName = workspace ?? basename(folder);
  const { projectPath } = manifest ? await checkoutOf(manifest, projectRoot) : { projectPath: '' };

  return {
    workspaceName,
    workspaceRoot: folder,
    worktreeRoot: await worktreeTop(folder, projectPath, workspaceName),
    projectRoot,
    project: manifest?.project.id ?? null,
  };
}

// Walks up one folder at a time. The first folder that is a named workspace, to Git or by its
// marker, wins; failing that, the first holding an ace.yaml is the default workspace of the
// project rooted there. In the same folder a named workspace wins over the ace.yaml.
async function locate(directory: string): Promise<Located | null> {
  let folder = directory;

  while (folder) {
    const found = (await worktreeWorkspaceAt(folder)) ?? (await markedAt(folder));

    if (found) {
      return found;
    }

    if (await lostWorkspaceAt(folder)) {
      return reject('workspace_link_broken');
    }

    if (await reachableStrictly(join(folder, 'ace.yaml'))) {
      return {
        workspaceName: 'default',
        workspaceRoot: folder,
        worktreeRoot: folder,
        projectRoot: folder,
        project: null,
      };
    }

    const parent = dirname(folder);

    if (parent === folder) {
      return null;
    }

    folder = parent;
  }

  return null;
}

async function markedAt(folder: string): Promise<Located | null> {
  const marker = await readWorkspaceMarker(folder);

  return marker
    ? {
        workspaceName: marker.workspace,
        workspaceRoot: folder,
        worktreeRoot: folder,
        projectRoot: marker.primaryRoot,
        project: marker.project,
      }
    : null;
}

// A named workspace reads its own ace.yaml when it has one (the worktree of a monorepo carries it),
// otherwise the primary's; either way every relative path resolves against the workspace folder.
// In a worktree of the project's own checkout that folder is the one of ace.yaml; in any other
// workspace it stands for the Compose project directory.
async function loadWorkspaceProject(input: {
  workspaceRoot: string;
  projectRoot: string;
  worktree: boolean;
}): Promise<Project> {
  const { workspaceRoot, projectRoot, worktree } = input;

  const own = join(workspaceRoot, 'ace.yaml');

  // A linked ace.yaml is the project's, read for the workspace folder.
  if (await reachableStrictly(own)) {
    return Load.execute({
      manifestFile: own,
      definitionDirectory: (await linksOut(own, workspaceRoot)) ? workspaceRoot : undefined,
      primaryDirectory: projectRoot,
    });
  }

  const primary = join(projectRoot, 'ace.yaml');

  if (!(await reachableStrictly(primary))) {
    return reject('project_required');
  }

  const primaryProject = await Load.execute({ manifestFile: primary });
  const ownCheckout = worktree && !Object.keys(primaryProject.manifest.repositories).length;

  const directory = ownCheckout
    ? workspaceRoot
    : workspaceDefinitionDirectory({
        manifest: primaryProject.manifest,
        projectRoot,
        workspaceRoot,
      });

  const inside = join(directory, 'ace.yaml');

  return Load.execute({
    manifestFile: (await reachableStrictly(inside)) ? inside : primary,
    definitionDirectory: directory,
    primaryDirectory: projectRoot,
  });
}

// The main checkout of a project that declares no repository is its own repository.
async function asDefault(project: Project, projectRoot: string): Promise<Project> {
  return { ...project, manifest: (await checkoutOf(project.manifest, projectRoot)).manifest };
}

// A named workspace that is a worktree is the checkout of a project that declares no repository.
function asWorktree(project: Project, worktree: boolean): Project {
  return worktree ? { ...project, manifest: withOwnCheckout(project.manifest) } : project;
}

// Whether a workspace's folder is a worktree: its `.git`, at the top, is then a file; a folder
// workspace has none.
async function isWorktree(worktreeRoot: string): Promise<boolean> {
  const git = join(worktreeRoot, '.git');

  return (await reachableStrictly(git)) && (await Deno.stat(git)).isFile;
}
