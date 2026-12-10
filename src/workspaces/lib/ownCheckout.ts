import { resolve, SEPARATOR } from '@std/path';
import type { Manifest } from '@/projects/schemas.ts';

// The one rule for a project: it is its own checkout when the folder of its ace.yaml is in a Git
// repository, at its top or below it, and it does not ask for folder workspaces. Its Compose project
// directory plays no part. `checkoutOf` reads which; these helpers are the pure part of the rule.

// The key of the repository a project that declares none has: its own checkout.
export const ownCheckoutKey = 'project';

// Its branch starts at the commit the main checkout is on.
const ownCheckout: Manifest['repositories'][string] = {
  path: '.',
  baseRef: 'HEAD',
  requires: [],
  environmentFiles: [],
};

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

// Whether the manifest's repository is the one `withOwnCheckout` added, not one it declares.
export function usesOwnCheckout(manifest: Manifest): boolean {
  return manifest.repositories[ownCheckoutKey] === ownCheckout;
}

export function declaresRepositories(manifest: Manifest): boolean {
  return Object.keys(manifest.repositories).length > 0 && !usesOwnCheckout(manifest);
}

// The repositories a worktree of this definition holds: the declared ones, else the checkout.
export function repositoriesOf(manifest: Manifest): Manifest['repositories'] {
  return manifest.workspaces.mode === 'directory' ? {} : withOwnCheckout(manifest).repositories;
}
