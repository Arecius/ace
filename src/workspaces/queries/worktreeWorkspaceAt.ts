// Which folders are the worktree workspaces of a project, read from Git. Nothing Ace wrote is
// needed: the name is the folder's, the main checkout is the one Git links it to.
import { basename, dirname, join, relative, resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import { ListCheckoutsBehind } from '@/git/operations/listCheckoutsBehind.ts';
import { repositoriesOf } from '@/workspaces/lib/ownCheckout.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';
import { FetchManifest } from '@/projects/operations/fetchManifest.ts';
import { FetchRepositoryPlace } from '@/git/operations/fetchRepositoryPlace.ts';
import { worktreeLinks } from '@/workspaces/queries/worktreeLinks.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import type { Manifest } from '@/projects/schemas.ts';

type WorktreeWorkspace = {
  workspaceName: string;
  // The project's folder in the workspace, below `worktreeRoot` for a project below the top of its
  // repository.
  workspaceRoot: string;
  worktreeRoot: string;
  projectRoot: string;
  // The id the main checkout's ace.yaml gives; null when it cannot be read.
  project: string | null;
};

// The worktree workspace whose folder or definition folder this is, found from inside it.
export async function worktreeWorkspaceAt(folder: string): Promise<WorktreeWorkspace | null> {
  const own = await FetchManifest.execute({ folder });

  // The project's own checkout, with or without an ace.yaml in the worktree.
  for (const projectRoot of await ListCheckoutsBehind.execute({ folder })) {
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
  const place = await FetchRepositoryPlace.execute({ folder });

  if (!place?.projectPath) {
    return null;
  }

  for (const checkout of await ListCheckoutsBehind.execute({ folder: place.top })) {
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

// A project that declares its repositories has them below the workspace folder, which holds a copy
// of its ace.yaml: each one's main checkout says where the project is.
async function declaredWorkspaceAt(
  folder: string,
  own: Manifest,
): Promise<WorktreeWorkspace | null> {
  const workspaceRoot = resolve(folder, own.compose.projectDirectory);

  for (const { path } of Object.values(repositoriesOf(own))) {
    for (const checkout of await ListCheckoutsBehind.execute({
      folder: join(workspaceRoot, path),
    })) {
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
  const main = await FetchManifest.execute({ folder: projectRoot });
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
