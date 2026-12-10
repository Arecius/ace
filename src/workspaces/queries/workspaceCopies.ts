import { join, resolve } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { type CopiedFile, definitionCopies } from '@/workspaces/lib/definitionCopies.ts';
import { environmentFilesRead } from '@/workspaces/queries/environmentFilesRead.ts';

// The files a workspace is given beside its worktrees: the definition files and, in a folder
// workspace, which has no checkout of the project, the environment files a worktree of it would get.
export async function workspaceCopies(input: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
  worktrees: string[];
}): Promise<CopiedFile[]> {
  const { manifest, projectRoot, workspaceRoot } = input;
  const definitions = definitionCopies(input);

  if (Object.keys(manifest.repositories).length) {
    return definitions;
  }

  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const given = new Set(definitions.map(({ destination }) => destination));

  const environment = (await environmentFilesRead({ manifest, projectRoot, directory }))
    .map((file) => ({ source: join(directory, file), destination: join(workspaceRoot, file) }))
    .filter(({ destination }) => !given.has(destination));

  return [...definitions, ...environment];
}
