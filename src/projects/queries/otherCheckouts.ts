// Two checkouts of one project (two clones, two copies of its folder) can be given the same
// workspaces folder. What is read here, from Git's links and the folder workspaces' markers, keeps
// each of them to its own workspaces.
import { basename, join, relative, resolve, SEPARATOR } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';
import { canonical, contains, exists } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { readWorkspaceMarker } from '@/projects/queries/readWorkspaceMarker.ts';
import { workspacesRoot } from '@/projects/queries/workspacesRoot.ts';
import { checkoutAnchor } from '@/projects/lib/ownCheckout.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import { workspaceFolder } from '@/projects/queries/workspaceFolder.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { checkoutsBehind, recordedWorktrees } from '@/infrastructure/worktreeLinks.ts';
import { manifestIn } from '@/projects/queries/manifestIn.ts';
import { worktreeLinks } from '@/projects/queries/worktreeLinks.ts';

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
  // The stacks that are theirs: each one's default workspace and those of their names.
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
    stacks: await stacksOf(
      { project: manifest.project.id, projectPath, root },
      workspaces,
      checkouts,
    ),
    recorded: new Set(await recordedNames(own, root)),
  };
}

// What `git config ace.workspacesRoot` can be set to for a checkout to have a folder of its own,
// named after the folder it is in.
export function ownWorkspacesRoot(projectRoot: string, shared: string): string {
  const name = basename(projectRoot);
  const suggested = `../${name}-workspaces`;

  return resolve(projectRoot, suggested) === shared ? `../${name}-own-workspaces` : suggested;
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
    return theirs && (await manifestIn(checkout))?.project.id === project ? checkout : null;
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
      const id = (await manifestIn(theirs))?.project.id;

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
  const [behind] = await checkoutsBehind(worktree);

  if (!behind || behind === repository) {
    return null;
  }

  return (await checkoutsBehind(repository)).includes(behind) ? null : behind;
}

// The names in the workspaces folder a checkout's repositories record a worktree under.
async function recordedNames({ manifest, projectRoot }: Place, root: string): Promise<string[]> {
  const names: string[] = [];
  const anchor = await anchorOf({ manifest, projectRoot });

  for (const { path } of Object.values(manifest.repositories)) {
    const repository = resolve(anchor, path);

    for (const folder of await recordedWorktrees(repository)) {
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
): Promise<Set<string>> {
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

  const stacks = new Set<string>();

  for (const [workspace, folder] of folders) {
    try {
      stacks.add(await composeProjectName({ project, workspace, folder }));
    } catch (error) {
      // A name that gives no stack name has no stack to keep.
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return stacks;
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
