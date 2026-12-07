import { isAbsolute, join, relative, resolve } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';
import type { Git } from '@/infrastructure/git.ts';
import {
  composeSource,
  environmentCandidates,
  hasServices,
  readCompose,
} from '@/projects/composeFile.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The one rule for the environment files a worktree of a project's own checkout gets from the main
// folder, when it is created and when a copy is missing later.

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

export async function isFile(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(onSystemError(null)))?.isFile ?? false;
}

// The paths ace.yaml writes, relative to the checkout; those that leave it are left out.
export function insideCheckout(directory: string, projectRoot: string, files: string[]): string[] {
  return files
    .map((file) => relative(directory, resolve(projectRoot, file)))
    .filter((file) => !isAbsolute(file) && !file.startsWith('..'));
}

// The files a commit does not hold; all of them when there is no commit.
export async function notInCommit(input: {
  git: Git;
  directory: string;
  commit: string | null;
  files: string[];
}): Promise<string[]> {
  const { git, directory, commit, files } = input;
  const missing: string[] = [];

  for (const file of files) {
    if (!commit || !(await git.fileMode(directory, commit, file))) {
      missing.push(file);
    }
  }

  return missing;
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
