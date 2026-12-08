import { join, resolve } from '@std/path';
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

// The one rule for a project: it is its own checkout when its Compose project directory is the top
// of a Git checkout (its `.git` is there) and it does not ask for folder workspaces.
export async function ownCheckoutAt(manifest: Manifest, projectRoot: string): Promise<Manifest> {
  const directory = resolve(projectRoot, manifest.compose.projectDirectory);
  const git = await Deno.stat(join(directory, '.git')).catch(onSystemError(null));

  return git && manifest.workspaces.mode !== 'directory' ? withOwnCheckout(manifest) : manifest;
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
