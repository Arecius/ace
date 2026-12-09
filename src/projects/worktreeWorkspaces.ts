// Which folders are the worktree workspaces of a project, read from Git. Nothing Ace wrote is
// needed: the name is the folder's, the main checkout is the one Git links it to.
import { basename, dirname, join, relative, resolve } from '@std/path';
import { parse } from '@std/yaml';
import { canonical } from '@/infrastructure/paths.ts';
import { onSystemError } from '@/core/systemError.ts';
import { WorkspaceMarkerSchema, workspacesRoot } from '@/projects/marker.ts';
import {
  checkoutAnchor,
  checkoutOf,
  repositoryPlace,
  withOwnCheckout,
} from '@/projects/ownCheckout.ts';
import { type Manifest, ManifestSchema } from '@/projects/schemas.ts';
import { checkoutsBehind, isLinkedWorktree, ownWorktree } from '@/infrastructure/worktreeLinks.ts';

type Place = { manifest: Manifest; projectRoot: string; workspaceRoot: string };

export type WorktreeLink = { repository: string; folder: string; broken: boolean };

export type WorktreeWorkspace = {
  workspaceName: string;
  // The project's folder in the workspace, below `worktreeRoot` for a project below the top of its
  // repository.
  workspaceRoot: string;
  worktreeRoot: string;
  projectRoot: string;
  // The id the main checkout's ace.yaml gives; null when it cannot be read.
  project: string | null;
};

// The repositories of the project that have their worktree in the workspace folder, the folder of
// the workspaces folder (the worktree's top for a project below the top of its repository).
export async function worktreeLinks(place: Place): Promise<WorktreeLink[]> {
  const { projectRoot, workspaceRoot } = place;
  const { manifest, projectPath } = await checkoutOf(place.manifest, projectRoot);
  const anchor = checkoutAnchor(manifest, projectRoot, projectPath);
  const links: WorktreeLink[] = [];

  for (const { path } of Object.values(manifest.repositories)) {
    const repository = resolve(anchor, path);
    const folder = join(workspaceRoot, path);
    const name = join(basename(dirname(workspaceRoot)), basename(workspaceRoot), path);
    const found = await ownWorktree({ repository, folder, place: name });

    if (found) {
      links.push({ repository, folder, broken: found.broken });
    }
  }

  return links;
}

// The worktree workspace whose folder or definition folder this is, found from inside it.
export async function worktreeWorkspaceAt(folder: string): Promise<WorktreeWorkspace | null> {
  const own = await manifestIn(folder);

  // The project's own checkout, with or without an ace.yaml in the worktree.
  for (const projectRoot of await checkoutsBehind(folder)) {
    const found = await workspaceOf({
      projectRoot,
      workspaceRoot: folder,
      worktreeRoot: folder,
      own,
    });

    if (found) {
      return found;
    }
  }

  const below = await belowTopWorkspaceAt(folder, own);

  if (below || !own) {
    return below;
  }

  return declaredWorkspaceAt(folder, own);
}

// A project below the top of its repository has its folder at the same place below the top of the
// worktree, which is the folder of its workspaces folder, as below each checkout behind it. Like the
// worktree of a project at the top, one with no ace.yaml reads the main checkout's.
async function belowTopWorkspaceAt(
  folder: string,
  own: Manifest | null,
): Promise<WorktreeWorkspace | null> {
  const place = await repositoryPlace(folder);

  if (!place?.projectPath) {
    return null;
  }

  for (const checkout of await checkoutsBehind(place.top)) {
    const found = await workspaceOf({
      projectRoot: join(checkout, place.projectPath),
      workspaceRoot: folder,
      worktreeRoot: place.top,
      own,
    });

    if (found) {
      return found;
    }
  }

  return null;
}

// Whether the folder, in which no workspace was found, is a workspace all the same: a linked
// worktree named as a workspace, in a folder named as the project's workspaces folder or holding
// what Ace's creation of one wrote last. Its link is broken or does not lead to the checkout; only
// that checkout can tell what it is, and where its workspaces folder is. The folder of the workspace
// is the folder of ace.yaml in a worktree of the project's own checkout, the Compose project
// directory for declared repositories.
export async function lostWorkspaceAt(folder: string): Promise<boolean> {
  const manifest = await manifestIn(folder);

  if (!manifest) {
    return false;
  }

  const directory = Object.keys(manifest.repositories).length
    ? resolve(folder, manifest.compose.projectDirectory)
    : folder;

  const tree = await worktreeHolding(directory);

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(basename(tree)).success) {
    return false;
  }

  const root = await workspacesRoot(manifest, folder);

  if (
    basename(dirname(tree)) !== basename(root) &&
    !(await exists(join(directory, '.ace', '.gitignore')))
  ) {
    return false;
  }

  for (const { path } of Object.values(repositoriesOf(manifest))) {
    if (await isLinkedWorktree(join(tree, path))) {
      return true;
    }
  }

  return false;
}

// The folder of the workspace a project's folder is in: the top of the linked worktree it lies
// below, else the folder itself.
async function worktreeHolding(directory: string): Promise<string> {
  const place = await repositoryPlace(directory);

  return place?.projectPath && (await isLinkedWorktree(place.top)) ? place.top : directory;
}

// Whether creating the workspace stopped before its end: the ignore file of Ace's folder, written
// last, is not there. A folder with a marker, which earlier versions wrote after it, was finished.
export async function unfinished(workspaceRoot: string): Promise<boolean> {
  const folder = join(workspaceRoot, '.ace');

  return (
    !(await exists(join(folder, '.gitignore'))) && !(await exists(join(folder, 'workspace.json')))
  );
}

// A project that declares its repositories has them below the workspace folder, which holds a copy
// of its ace.yaml: each one's main checkout says where the project is.
async function declaredWorkspaceAt(
  folder: string,
  own: Manifest,
): Promise<WorktreeWorkspace | null> {
  const workspaceRoot = resolve(folder, own.compose.projectDirectory);

  for (const { path } of Object.values(repositoriesOf(own))) {
    for (const checkout of await checkoutsBehind(join(workspaceRoot, path))) {
      const directory = resolve(
        checkout,
        ...path
          .split('/')
          .filter((part) => part !== '.')
          .map(() => '..'),
      );

      const found =
        join(directory, path) === checkout
          ? await workspaceOf({
              projectRoot: join(directory, relative(workspaceRoot, folder)),
              workspaceRoot,
              worktreeRoot: workspaceRoot,
              own,
            })
          : null;

      if (found) {
        return found;
      }
    }
  }

  return null;
}

// The workspace of the checkout at `projectRoot`, when the worktree's folder is in its workspaces
// folder and Git links the two. The main checkout's ace.yaml says where that folder is; the
// workspace's own does when the main one cannot be read.
async function workspaceOf(input: {
  projectRoot: string;
  workspaceRoot: string;
  worktreeRoot: string;
  own: Manifest | null;
}): Promise<WorktreeWorkspace | null> {
  const { projectRoot, workspaceRoot, worktreeRoot, own } = input;
  const main = await manifestIn(projectRoot);
  const manifest = main ?? own;
  const workspaceName = basename(worktreeRoot);

  if (!manifest || !WorkspaceMarkerSchema.shape.workspace.safeParse(workspaceName).success) {
    return null;
  }

  if (dirname(worktreeRoot) !== (await canonical(await workspacesRoot(manifest, projectRoot)))) {
    return null;
  }

  const links = await worktreeLinks({ manifest, projectRoot, workspaceRoot: worktreeRoot });

  return links.length
    ? { workspaceName, workspaceRoot, worktreeRoot, projectRoot, project: main?.project.id ?? null }
    : null;
}

// The repositories a worktree of this definition holds: the declared ones, else the checkout.
function repositoriesOf(manifest: Manifest): Manifest['repositories'] {
  return manifest.workspaces.mode === 'directory' ? {} : withOwnCheckout(manifest).repositories;
}

// The manifest of a folder, read only to place it; null when there is none that can be read.
export async function manifestIn(folder: string): Promise<Manifest | null> {
  try {
    const text = await Deno.readTextFile(join(folder, 'ace.yaml'));
    const parsed = ManifestSchema.safeParse(parse(text));

    return parsed.success ? parsed.data : null;
  } catch (error) {
    return error instanceof SyntaxError ? null : onSystemError(null)(error);
  }
}

async function exists(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(onSystemError(null))) !== null;
}
