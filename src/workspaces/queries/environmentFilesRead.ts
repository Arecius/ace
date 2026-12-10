// The one rule for the environment files a worktree of a project's own checkout, or a folder
// workspace, gets from the main folder, when it is created and when a copy is missing later.
import { join } from '@std/path';
import { isFile } from '@/infrastructure/paths.ts';
import { FetchComposeEnvironmentFiles } from '@/projects/operations/fetchComposeEnvironmentFiles.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { insideCheckout } from '@/workspaces/lib/environmentCopies.ts';

// Those Compose reads that are files in the main folder: `.env`, the `env_file` entries of the
// services `ace up` starts and the ones `compose.environmentFiles` names. Relative to the Compose
// project directory, `directory`.
export async function environmentFilesRead(input: {
  manifest: Manifest;
  projectRoot: string;
  directory: string;
}): Promise<string[]> {
  const { manifest, projectRoot, directory } = input;

  const read = [
    ...(await FetchComposeEnvironmentFiles.execute({ manifest, projectRoot })),
    ...insideCheckout(directory, projectRoot, manifest.compose.environmentFiles),
  ];

  const files: string[] = [];

  for (const file of new Set(read)) {
    if (await isFile(join(directory, file))) {
      files.push(file);
    }
  }

  return files;
}
