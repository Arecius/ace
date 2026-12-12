// Two checkouts of one project (two clones, two copies of its folder) can be given the same
// workspaces folder. What is read here, from Git's links and the folder workspaces' markers, keeps
// each of them to its own workspaces.
import { basename, join, relative, resolve, SEPARATOR } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';
import { canonical, contains, exists } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { readWorkspaceMarker } from '@/workspaces/queries/readWorkspaceMarker.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { checkoutAnchor } from '@/workspaces/lib/ownCheckout.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';
import { workspaceFolder } from '@/workspaces/queries/workspaceFolder.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { ListCheckoutsBehind } from '@/git/operations/listCheckoutsBehind.ts';
import { ListRecordedWorktrees } from '@/git/operations/listRecordedWorktrees.ts';
import { FetchManifest } from '@/projects/operations/fetchManifest.ts';
import { worktreeLinks } from '@/workspaces/queries/worktreeLinks.ts';

export type OtherCheckouts = {
  // The workspaces folder of this checkout.
  root: string;
  // Whether it holds another checkout's workspaces.
  shared: boolean;
  // Those checkouts: the folders of their ace.yaml.
  checkouts: string[];
  // The names in the folder that are theirs, with whose: held there, or deleted by hand and still
  // recorded by their Git.
  workspaces: Map<string, string>;
  // The stacks that are theirs: each one's default workspace and those of their names, and the
  // stacks of every worktree Git records outside this folder.
  stacks: Set<string>;
  // The names in the folder this checkout's Git records a worktree for.
  recorded: Set<string>;
};

type Place = { manifest: Manifest; projectRoot: string };

export async function otherCheckouts(place: Place): Promise<OtherCheckouts> {
  const { manifest, projectPath } = await checkoutOf(place.manifest, place.projectRoot);
  const own = { manifest, projectRoot: await canonical(place.projectRoot) };
  const root = await canonical(await workspacesRoot(manifest, own.projectRoot));
  const workspaces = new Map<string, string>();

  for (const name of await folderNames(root)) {
    const owner = await ownerOfFolder(own, join(root, name));

    if (owner) {
      workspaces.set(name, owner);
    }
  }

  const checkouts = [...new Set(workspaces.values())].sort();

  for (const checkout of checkouts) {
    for (const name of await recordedNames({ manifest, projectRoot: checkout }, root)) {
      if (!workspaces.has(name) && !(await exists(join(root, name)))) {
        workspaces.set(name, checkout);
      }
    }
  }

  return {
    root,
    shared: checkouts.length > 0,
    checkouts,
    workspaces,
    stacks: new Set([
      ...(await stacksOf(
        { project: manifest.project.id, projectPath, root },
        workspaces,
        checkouts,
      )),
      ...(await worktreeStacks(own, root)),
    ]),
    recorded: new Set(await recordedNames(own, root)),
  };
}

// The other checkout of this project a folder of the workspaces folder belongs to; null when it is
// this one's, another project's or nobody's that can be told.
async function ownerOfFolder(own: Place, folder: string): Promise<string | null> {
  const { manifest, projectRoot } = own;
  const project = manifest.project.id;
  const marker = await usableMarker(folder);

  if (marker) {
    const checkout = await canonical(marker.primaryRoot);
    const theirs = marker.project === project && checkout !== projectRoot;

    // A marker naming a checkout that is gone says nothing about who uses the folder now.
    return theirs && (await FetchManifest.execute({ folder: checkout }))?.project.id === project
      ? checkout
      : null;
  }

  if ((await worktreeLinks({ ...own, workspaceRoot: folder })).length) {
    return null;
  }

  const anchor = await anchorOf(own);

  for (const { path } of Object.values(manifest.repositories)) {
    const behind = await otherRepository(resolve(anchor, path), join(folder, path));

    if (behind) {
      // From their repository up to where their ace.yaml is, as ours is from ours.
      const up = path.split('/').filter((part) => part && part !== '.');
      const theirs = join(resolve(behind, ...up.map(() => '..')), relative(anchor, projectRoot));
      const id = (await FetchManifest.execute({ folder: theirs }))?.project.id;

      if (id === undefined || id === project) {
        return theirs;
      }
    }
  }

  return null;
}

// The main checkout behind a worktree at `worktree` when that is not the repository at `ours`.
async function otherRepository(ours: string, worktree: string): Promise<string | null> {
  const repository = await canonical(ours);
  const [behind] = await ListCheckoutsBehind.execute({ folder: worktree });

  if (!behind || behind === repository) {
    return null;
  }

  return (await ListCheckoutsBehind.execute({ folder: repository })).includes(behind)
    ? null
    : behind;
}

// The names in the workspaces folder a checkout's repositories record a worktree under.
async function recordedNames({ manifest, projectRoot }: Place, root: string): Promise<string[]> {
  const names: string[] = [];
  const anchor = await anchorOf({ manifest, projectRoot });

  for (const { path } of Object.values(manifest.repositories)) {
    const repository = resolve(anchor, path);

    for (const folder of await ListRecordedWorktrees.execute({ checkout: repository })) {
      if (folder !== root && contains(root, folder)) {
        names.push(relative(root, folder).split(SEPARATOR)[0]);
      }
    }
  }

  return names;
}

// What a checkout's paths are taken from; see `checkoutAnchor`.
async function anchorOf(place: Place): Promise<string> {
  const { manifest, projectPath } = await checkoutOf(place.manifest, place.projectRoot);

  return checkoutAnchor(manifest, place.projectRoot, projectPath);
}

async function stacksOf(
  place: { project: string; projectPath: string; root: string },
  workspaces: Map<string, string>,
  checkouts: string[],
): Promise<string[]> {
  const { project, projectPath, root } = place;

  const folders = [
    ...checkouts.map((checkout) => ['default', checkout]),
    ...(await Promise.all(
      [...workspaces.keys()].map(async (name) => [
        name,
        await workspaceFolder(root, name, projectPath),
      ]),
    )),
  ];

  return namesOf(project, folders);
}

// The stacks of the worktrees Git records for the project's repositories outside this checkout's
// workspaces folder: each can be a checkout of its own (its `default` stack) or a workspace of one
// (the stack its folder names). A stack with no container says nothing of where it ran, but its
// name holds the hash of its folder, and these are the folders it can have run from. A worktree
// whose folder is gone gives none: what it left is not anybody's to keep.
async function worktreeStacks(own: Place, root: string): Promise<string[]> {
  const { manifest, projectPath } = await checkoutOf(own.manifest, own.projectRoot);
  const project = manifest.project.id;
  const anchor = await canonical(checkoutAnchor(manifest, own.projectRoot, projectPath));
  const inside = relative(anchor, own.projectRoot);
  const stacks: string[] = [];

  for (const { path } of Object.values(manifest.repositories)) {
    const repository = resolve(anchor, path);

    const worktrees = new Set([
      ...(await ListCheckoutsBehind.execute({ folder: repository })),
      ...(await ListRecordedWorktrees.execute({ checkout: repository })),
    ]);

    for (const worktree of worktrees) {
      const top = await topOf(worktree, path);

      if (top && top !== anchor && !contains(root, top)) {
        stacks.push(
          ...(await namesOf(project, [
            ['default', join(top, inside)],
            [basename(top), projectPath ? join(top, projectPath) : top],
          ])),
        );
      }
    }
  }

  return stacks;
}

// Where a worktree of the repository at `path` puts the top of its checkout or workspace; null
// when its folder is gone or it does not end in that path.
async function topOf(worktree: string, path: string): Promise<string | null> {
  if (!(await exists(worktree))) {
    return null;
  }

  const folder = await canonical(worktree);
  const up = path.split('/').filter((part) => part && part !== '.');
  const top = resolve(folder, ...up.map(() => '..'));

  return resolve(top, path) === folder ? top : null;
}

// The stack name of each workspace name and folder that gives one.
async function namesOf(project: string, folders: string[][]): Promise<string[]> {
  const names: string[] = [];

  for (const [workspace, folder] of folders) {
    try {
      names.push(await FetchComposeName.execute({ project, workspace, folder }));
    } catch (error) {
      // A name that gives no stack name has no stack to keep.
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return names;
}

async function usableMarker(folder: string) {
  try {
    return await readWorkspaceMarker(folder);
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

// The folders of the workspaces folder; none when it cannot be read, which the listing of this
// checkout's own workspaces answers for.
async function folderNames(root: string): Promise<string[]> {
  try {
    const entries = await Array.fromAsync(Deno.readDir(root));

    return entries.filter(({ isDirectory }) => isDirectory).map(({ name }) => name);
  } catch (error) {
    return onSystemError<string[]>([])(error);
  }
}
