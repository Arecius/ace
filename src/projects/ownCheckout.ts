import { basename, dirname, join, relative, resolve, SEPARATOR } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The key of the repository a project that declares none has: its own checkout.
export const ownCheckoutKey = 'project';

// Its branch starts at the commit the main checkout is on.
const ownCheckout: Manifest['repositories'][string] = {
  path: '.',
  baseRef: 'HEAD',
  requires: [],
  environmentFiles: [],
};

// The one rule for a project: it is its own checkout when the folder of its ace.yaml is in a Git
// repository, at its top or below it, and it does not ask for folder workspaces. Its Compose project
// directory plays no part.
export async function ownCheckoutAt(manifest: Manifest, projectRoot: string): Promise<Manifest> {
  return (await checkoutOf(manifest, projectRoot)).manifest;
}

// The manifest by that rule, with the project's path from the top of its repository: `''` at the
// top, and for a project that declares repositories, asks for folder workspaces or is in none.
export async function checkoutOf(
  manifest: Manifest,
  projectRoot: string,
): Promise<{ manifest: Manifest; projectPath: string }> {
  if (declaresRepositories(manifest) || manifest.workspaces.mode === 'directory') {
    return { manifest, projectPath: '' };
  }

  const place = await repositoryPlace(projectRoot);

  return place
    ? { manifest: withOwnCheckout(manifest), projectPath: place.projectPath }
    : { manifest, projectPath: '' };
}

// What the paths of a main checkout are taken from, to give them their place in a workspace: the
// Compose project directory for a project that declares its repositories, else the top of the
// repository the folder of ace.yaml is in. A path X of the main checkout is
// `join(worktreeRoot, relative(anchor, X))` in the workspace.
export function checkoutAnchor(
  manifest: Manifest,
  projectRoot: string,
  projectPath: string,
): string {
  return declaresRepositories(manifest)
    ? resolve(projectRoot, manifest.compose.projectDirectory)
    : upFrom(projectRoot, projectPath);
}

// The top of the worktree of a named workspace whose project's folder is `folder`: the folder of
// the workspaces folder, named after the workspace and holding `.git`. `folder` itself for a project
// at the top of its repository, and for a folder workspace, which has no worktree.
export async function worktreeTop(
  folder: string,
  projectPath: string,
  workspaceName: string,
): Promise<string> {
  const top = upFrom(folder, projectPath);
  const below = top !== folder && basename(top) === workspaceName;

  return below && (await Deno.lstat(join(top, '.git')).catch(onSystemError(null))) ? top : folder;
}

// The folder `path` leads up from: `folder` itself for `''`.
export function upFrom(folder: string, path: string): string {
  return path ? resolve(folder, ...path.split(SEPARATOR).map(() => '..')) : folder;
}

// The manifest with the project's own checkout as its one repository; a manifest that declares
// repositories is given back as it is.
export function withOwnCheckout(manifest: Manifest): Manifest {
  return Object.keys(manifest.repositories).length
    ? manifest
    : { ...manifest, repositories: { [ownCheckoutKey]: ownCheckout } };
}

// The own checkout with the files its new worktree gets from the main checkout, copied as the
// environment files of a declared repository are.
export function withOwnCheckoutCopies(manifest: Manifest, files: string[]): Manifest {
  const environmentFiles = files.map((file) => ({
    source: file,
    destination: file,
    workspaceSource: 'primary' as const,
  }));

  return { ...manifest, repositories: { [ownCheckoutKey]: { ...ownCheckout, environmentFiles } } };
}

// The Git repository a folder is in: its top, the nearest folder up holding `.git` (a folder, or a
// file in a linked worktree), and the folder's path from there, `''` at the top. Read from the
// filesystem only; null when no folder up holds `.git`.
export async function repositoryPlace(
  folder: string,
): Promise<{ top: string; projectPath: string } | null> {
  let top = resolve(folder);

  while (!(await Deno.stat(join(top, '.git')).catch(onSystemError(null)))) {
    const parent = dirname(top);

    if (parent === top) {
      return null;
    }

    top = parent;
  }

  return { top, projectPath: relative(top, resolve(folder)) };
}

// Whether the manifest's repository is the one `withOwnCheckout` added, not one it declares.
export function usesOwnCheckout(manifest: Manifest): boolean {
  return manifest.repositories[ownCheckoutKey] === ownCheckout;
}

function declaresRepositories(manifest: Manifest): boolean {
  return Object.keys(manifest.repositories).length > 0 && !usesOwnCheckout(manifest);
}
