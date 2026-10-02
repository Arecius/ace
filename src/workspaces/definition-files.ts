import { isAbsolute, join, relative, resolve } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import type { Manifest } from '@/projects/schemas.ts';

export type CopiedFile = { source: string; destination: string };

// The definition files a named workspace needs that no repository worktree provides: the
// manifest and the Compose files, at the same place relative to the project directory as in the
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

  const files = ['ace.yaml', ...manifest.compose.files, ...manifest.compose.environmentFiles];

  const copies = files.flatMap((file) => {
    const source = resolve(projectRoot, file);
    const place = relative(projectDirectory, source);
    const destination = join(workspaceRoot, place);
    const outside = isAbsolute(place) || place.startsWith('..');

    return outside || worktrees.some((worktree) => contains(worktree, destination))
      ? []
      : [{ source, destination }];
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
