import { isAbsolute, join, relative, resolve } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import type { Manifest } from '@/projects/schemas.ts';

// `link`: given to the workspace as a link to the source where the system makes links.
export type CopiedFile = { source: string; destination: string; link?: boolean };

// The definition files a named workspace needs that no repository worktree provides: the
// manifest, the Compose files and their environment files, at the same place relative to the project directory as in the
// primary checkout. A file that would land inside a worktree comes from Git instead.
export function definitionCopies({
  manifest,
  projectRoot,
  workspaceRoot,
  worktrees,
}: {
  manifest: Manifest;
  // The folder of the primary checkout's ace.yaml.
  projectRoot: string;
  workspaceRoot: string;
  worktrees: string[];
}): CopiedFile[] {
  const projectDirectory = resolve(projectRoot, manifest.compose.projectDirectory);

  // The environment files hold values of their own in each workspace, so they stay copies.
  const linked = ['ace.yaml', ...manifest.compose.files];

  const copies = [...linked, ...manifest.compose.environmentFiles].flatMap((file) => {
    const source = resolve(projectRoot, file);
    const place = relative(projectDirectory, source);
    const destination = join(workspaceRoot, place);
    const outside = isAbsolute(place) || place.startsWith('..');

    return outside || worktrees.some((worktree) => contains(worktree, destination))
      ? []
      : [{ source, destination, link: linked.includes(file) }];
  });

  return copies;
}

// Where the manifest of a workspace lives: the same place relative to the workspace folder as the
// primary's manifest has relative to the primary's project directory.
export function workspaceDefinitionDirectory({
  manifest,
  projectRoot,
  workspaceRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
}): string {
  const place = relative(resolve(projectRoot, manifest.compose.projectDirectory), projectRoot);

  return isAbsolute(place) || place.startsWith('..') ? workspaceRoot : join(workspaceRoot, place);
}
