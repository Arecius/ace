import { join, relative } from '@std/path';
import { contains, leadsNowhere, leadsTo } from '@/infrastructure/paths.ts';
import type { CopiedFile } from '@/workspaces/lib/definitionCopies.ts';
import { type Folders, mirrors } from '@/workspaces/lib/definitionLinks.ts';

type ForeignContentsInput = {
  workspaceRoot: string;
  // The project's, which the links of the definition files lead into.
  projectDirectory: string;
  worktrees: string[];
  copies: CopiedFile[];
  identical: boolean;
};

type Kind = 'ours' | 'search' | 'foreign';

// What a workspace folder holds that Ace did not put there: everything except the `.ace` folder,
// the given worktrees, the links to the project's files and the given copied files. With
// `identical`, a copied file only counts as Ace's while it still has the bytes of its source (an
// edited copy is the user's work). A link is never followed.
export async function foreignContents(input: ForeignContentsInput): Promise<string[]> {
  const { workspaceRoot, worktrees } = input;

  // The folder itself is the worktree: what it holds is Git's business.
  if (worktrees.includes(workspaceRoot)) {
    return [];
  }

  const found = await walk(input, workspaceRoot);

  return found.sort();
}

// The foreign entries of a folder and of the folders in it that lead to something of Ace's, as
// paths from the workspace folder.
async function walk(input: ForeignContentsInput, folder: string): Promise<string[]> {
  const found: string[] = [];

  for await (const entry of Deno.readDir(folder)) {
    const path = join(folder, entry.name);
    const kind = await classify(input, folder, entry);

    if (kind === 'search') {
      found.push(...(await walk(input, path)));
    } else if (kind === 'foreign') {
      found.push(relative(input.workspaceRoot, path));
    }
  }

  return found;
}

// `ace` is Ace's own folder and a worktree is Git's; a folder leading to one is searched, as is
// one holding only links of Ace's; a copy is Ace's while it is a plain file (and, with
// `identical`, still the source's bytes).
async function classify(
  input: ForeignContentsInput,
  folder: string,
  entry: Deno.DirEntry,
): Promise<Kind> {
  const { workspaceRoot, worktrees, copies, identical } = input;
  const path = join(folder, entry.name);
  const copy = copies.find(({ destination }) => destination === path);

  if ((folder === workspaceRoot && entry.name === '.ace') || worktrees.includes(path)) {
    return 'ours';
  }

  if (entry.isSymlink) {
    return (await aceLink(path, input, copy?.link ? copy.source : undefined)) ? 'ours' : 'foreign';
  }

  if (copy) {
    return entry.isFile && (!identical || (await sameBytes(copy.source, path)))
      ? 'ours'
      : 'foreign';
  }

  const leadsToOurs = [...worktrees, ...copies.map(({ destination }) => destination)].some(
    (inside) => contains(path, inside),
  );

  // A folder Ace made for links the project's ace.yaml no longer names is searched too.
  return entry.isDirectory && (leadsToOurs || (await onlyAceLinks(input, path)))
    ? 'search'
    : 'foreign';
}

async function onlyAceLinks(input: ForeignContentsInput, folder: string): Promise<boolean> {
  let found = false;

  for await (const entry of Deno.readDir(folder)) {
    const path = join(folder, entry.name);

    const ours = entry.isSymlink
      ? await aceLink(path, input)
      : entry.isDirectory && (await onlyAceLinks(input, path));

    if (!ours) {
      return false;
    }

    found = true;
  }

  return found;
}

// Whether two files hold the same bytes; false when either is missing.
export async function sameBytes(left: string, right: string): Promise<boolean> {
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

// Whether the link at `path` is one Ace may delete without losing anything: it leads to the
// project's file at the same place, whether or not that is still there, or it is where the link to
// `source` goes and leads to it or nowhere.
async function aceLink(path: string, folders: Folders, source?: string): Promise<boolean> {
  if (mirrors(path, await Deno.readLink(path), folders)) {
    return true;
  }

  if (source === undefined) {
    return false;
  }

  const nowhere = await leadsNowhere(path);
  const toSource = await leadsTo(path, source);

  return nowhere || toSource;
}
