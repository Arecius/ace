// A workspace's definition files are links to the project's, so it follows them. Whether a file is
// a link, and Ace's, is read from the folder: Ace's link leads to the same place in the project.
import { dirname, join, relative, resolve } from '@std/path';
import { canonical, contains } from '@/infrastructure/paths.ts';
import { onSystemError } from '@/core/systemError.ts';
import { type CopiedFile, definitionCopies } from '@/projects/definitionFiles.ts';
import { checkoutOf, upFrom } from '@/projects/ownCheckout.ts';
import type { Manifest } from '@/projects/schemas.ts';

type Folders = { workspaceRoot: string; projectDirectory: string };

// Relative, so the link holds when the project and its workspaces move together.
export function linkTarget(source: string, destination: string): string {
  return relative(dirname(destination), source);
}

// The refusals of a system or filesystem that makes no symbolic links: Windows without the
// privilege for them, FAT, some network shares.
export function linkRefused(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return (
    error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotSupported ||
    ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code as string)
  );
}

// Whether a link at `path` pointing at `target` leads to the same place in the project.
export function mirrors(path: string, target: string, folders: Folders): boolean {
  const { workspaceRoot, projectDirectory } = folders;

  return resolve(dirname(path), target) === join(projectDirectory, relative(workspaceRoot, path));
}

// Whether the link at `path` is one Ace may delete without losing anything: it leads to the
// project's file at the same place, whether or not that is still there, or it is where the link to
// `source` goes and leads to it or nowhere.
export async function aceLink(path: string, folders: Folders, source?: string): Promise<boolean> {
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

// Whether `path` is a link to the file `file` names.
export async function leadsTo(path: string, file: string): Promise<boolean> {
  return (await isLink(path)) && (await canonical(path)) === (await canonical(file));
}

// Whether `path` is a link that leads out of the folder.
export async function linksOut(path: string, folder: string): Promise<boolean> {
  return (await isLink(path)) && !contains(await canonical(folder), await canonical(path));
}

// The links to definition files that lead nowhere while the project has the file, as after the
// project folder was renamed.
export async function brokenDefinitionLinks(input: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<CopiedFile[]> {
  const { manifest, projectRoot, workspaceRoot } = input;
  const { projectPath } = await checkoutOf(manifest, projectRoot);
  const tree = upFrom(workspaceRoot, projectPath);
  const worktrees: string[] = [];

  for (const { path } of Object.values(manifest.repositories)) {
    if (await there(join(tree, path, '.git'))) {
      worktrees.push(join(tree, path));
    }
  }

  const broken: CopiedFile[] = [];

  for (const copy of definitionCopies({ ...input, worktrees })) {
    if (copy.link && (await leadsNowhere(copy.destination)) && (await there(copy.source))) {
      broken.push(copy);
    }
  }

  return broken;
}

export async function leadsNowhere(path: string): Promise<boolean> {
  return (await isLink(path)) && !(await there(path));
}

async function isLink(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(onSystemError(null)))?.isSymlink === true;
}

// Whether the path leads to something, following links.
async function there(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(onSystemError(null))) !== null;
}
