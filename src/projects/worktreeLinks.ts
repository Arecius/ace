// Git's own record of a repository's worktrees (gitrepository-layout): a worktree's `.git` is a
// file naming its folder under the repository's `worktrees/`, and that folder's `gitdir` names the
// worktree's `.git` back. Moving the repository breaks the first; moving a worktree, the second.
import { basename, dirname, join, resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import { onSystemError } from '@/core/systemError.ts';

// `broken`: one of the two links no longer leads to the other, until Git repairs them.
export type OwnWorktree = { broken: boolean };

// Where a worktree's `.git` file points; null when the folder has none.
export async function gitPointer(folder: string): Promise<string | null> {
  const text = await textOf(join(folder, '.git'));
  const target = text?.match(/^gitdir: (.+)$/m)?.[1]?.trim();

  return target ? resolve(folder, target) : null;
}

// Whether the folder is a linked worktree, as far as it can tell: its `.git` names the folder
// Git keeps for one, or nothing that is there.
export async function isLinkedWorktree(folder: string): Promise<boolean> {
  const target = await gitPointer(folder);

  if (!target) {
    return false;
  }

  const found = await exists(target);
  const linked = await exists(join(target, 'commondir'));

  return !found || linked;
}

// Whether `folder` is a worktree of the repository checked out at `repository`. The folder's name
// does not make it one: its `.git` must name this repository, or name nothing that is there while
// this repository still records it, as after a move. A copy of a worktree is not one.
export async function ownWorktree(input: {
  repository: string;
  folder: string;
  // The last segments of the folder's path, which a worktree keeps when its parents move.
  place: string;
}): Promise<OwnWorktree | null> {
  const { repository, place } = input;
  const target = await gitPointer(input.folder);
  const common = target ? await commonDirectory(repository) : null;

  if (!target || !common) {
    return null;
  }

  const folder = await canonical(input.folder);
  const records = join(common, 'worktrees');
  const found = await exists(target);

  if (found && dirname(await canonical(target)) !== records) {
    return null;
  }

  const recorded = await recordedFolder(join(records, basename(target)));

  if (recorded === folder) {
    return { broken: !found };
  }

  // Moved: the folder Git recorded is gone.
  if (recorded && !(await exists(recorded)) && (found || endsWith(recorded, place))) {
    return { broken: true };
  }

  return null;
}

// The checkouts of the repository a linked worktree at `folder` belongs to, its main one first;
// none when `folder` is no linked worktree or its link is broken.
export async function checkoutsBehind(folder: string): Promise<string[]> {
  const target = await gitPointer(folder);
  const shared = target ? (await textOf(join(target, 'commondir')))?.trim() : null;

  if (!target || !shared) {
    return [];
  }

  const common = await canonical(resolve(target, shared));
  const main = await mainCheckout(common);
  const linked: string[] = [];

  for (const name of await entryNames(join(common, 'worktrees'))) {
    const recorded = await recordedFolder(join(common, 'worktrees', name));

    if (recorded && (await exists(recorded))) {
      linked.push(recorded);
    }
  }

  const own = await canonical(folder);

  return [...(main ? [main] : []), ...linked.sort()].filter((checkout) => checkout !== own);
}

// The worktree folders the repository checked out at `checkout` records, deleted ones included.
export async function recordedWorktrees(checkout: string): Promise<string[]> {
  const common = await commonDirectory(checkout);
  const folders: string[] = [];

  for (const name of common ? await entryNames(join(common, 'worktrees')) : []) {
    const recorded = await recordedFolder(join(common as string, 'worktrees', name));

    if (recorded) {
      folders.push(recorded);
    }
  }

  return folders;
}

// The Git directory every worktree of a checkout shares; null when it is no checkout.
export async function commonDirectory(checkout: string): Promise<string | null> {
  const target = (await gitPointer(checkout)) ?? join(checkout, '.git');
  const shared = (await textOf(join(target, 'commondir')))?.trim();

  return (await exists(target)) ? canonical(shared ? resolve(target, shared) : target) : null;
}

// A repository's own checkout: the folder holding `.git`, or what a submodule's config names.
async function mainCheckout(common: string): Promise<string | null> {
  if (basename(common) === '.git') {
    return dirname(common);
  }

  const configured = (await textOf(join(common, 'config')))?.match(/^\s*worktree\s*=\s*(.+)$/m);

  return configured ? canonical(resolve(common, configured[1].trim())) : null;
}

// The worktree folder a `worktrees/<id>` record names.
async function recordedFolder(record: string): Promise<string | null> {
  const back = (await textOf(join(record, 'gitdir')))?.trim();

  return back ? canonical(dirname(resolve(record, back))) : null;
}

function endsWith(path: string, place: string): boolean {
  return path === place || path.endsWith(`/${place}`);
}

async function textOf(path: string): Promise<string | null> {
  return Deno.readTextFile(path).catch(onSystemError(null));
}

async function exists(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(onSystemError(null))) !== null;
}

async function entryNames(folder: string): Promise<string[]> {
  try {
    return (await Array.fromAsync(Deno.readDir(folder))).map(({ name }) => name);
  } catch (error) {
    return onSystemError<string[]>([])(error);
  }
}
