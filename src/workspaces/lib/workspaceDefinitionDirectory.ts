import { isAbsolute, join, relative, resolve } from '@std/path';
import type { Manifest } from '@/projects/schemas.ts';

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
