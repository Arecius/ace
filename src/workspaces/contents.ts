import { join, relative } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import type { CopiedFile } from '@/workspaces/definition-files.ts';

async function sameBytes(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([Deno.readFile(left), Deno.readFile(right)]);

    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// What a workspace folder holds that Ace did not put there: everything except the `.ace` folder,
// the given worktrees and the given copied files. With `identical`, a copied file only counts as
// Ace's while it still has the bytes of its source (an edited copy is the user's work).
export async function foreignContents({
  workspaceRoot,
  worktrees,
  copies,
  identical,
}: {
  workspaceRoot: string;
  worktrees: string[];
  copies: CopiedFile[];
  identical: boolean;
}): Promise<string[]> {
  // The folder itself is the worktree: what it holds is Git's business.
  if (worktrees.includes(workspaceRoot)) {
    return [];
  }

  const found: string[] = [];

  // `ace` is Ace's own folder and a worktree is Git's; a folder leading to one is searched; a
  // copy is Ace's while it is a plain file (and, with `identical`, still the source's bytes).
  async function classify(
    folder: string,
    entry: Deno.DirEntry,
  ): Promise<'ours' | 'search' | 'foreign'> {
    const path = join(folder, entry.name);
    const copy = copies.find(({ destination }) => destination === path);

    if ((folder === workspaceRoot && entry.name === '.ace') || worktrees.includes(path)) {
      return 'ours';
    }

    if (copy) {
      return entry.isFile && (!identical || (await sameBytes(copy.source, path)))
        ? 'ours'
        : 'foreign';
    }

    const leadsToOurs = [...worktrees, ...copies.map(({ destination }) => destination)].some(
      (inside) => contains(path, inside),
    );

    return entry.isDirectory && leadsToOurs ? 'search' : 'foreign';
  }

  async function walk(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);
      const kind = await classify(folder, entry);

      if (kind === 'search') {
        await walk(path);
      } else if (kind === 'foreign') {
        found.push(relative(workspaceRoot, path));
      }
    }
  }

  await walk(workspaceRoot);

  return found.sort();
}
