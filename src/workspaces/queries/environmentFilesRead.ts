// The one rule for the environment files a worktree of a project's own checkout, or a folder
// workspace, gets from the main folder, when it is created and when a copy is missing later.
import { join, resolve } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';
import { isFile } from '@/infrastructure/paths.ts';
import {
  composeSource,
  environmentCandidates,
  hasServices,
  readCompose,
} from '@/projects/lib/composeFile.ts';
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
    ...(await serviceEnvironmentFiles(manifest, projectRoot)),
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

// `.env` and the `env_file` entries, as the main checkout's Compose files write them. A file that
// cannot be read as Compose names none: Compose reports what it misses when it runs.
async function serviceEnvironmentFiles(manifest: Manifest, projectRoot: string): Promise<string[]> {
  const { files, profiles } = manifest.compose;

  const sources = await Promise.all(
    files.map(async (file) =>
      composeSource(
        file,
        await Deno.readTextFile(resolve(projectRoot, file)).catch(onSystemError('')),
      ),
    ),
  );

  const contents = readCompose(sources.filter(hasServices));

  return contents
    ? environmentCandidates(contents, { profiles, services: manifest.defaults.services })
    : [];
}
