import { resolve } from '@std/path';
import { operation } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';
import {
  composeSource,
  environmentCandidates,
  hasServices,
  readCompose,
} from '@/projects/lib/composeFile.ts';
import type { Manifest } from '@/projects/schemas.ts';

type FetchComposeEnvironmentFilesInput = { manifest: Manifest; projectRoot: string };

/**
 * Projects.FetchComposeEnvironmentFiles: reads the main checkout's Compose files for
 * `.env` and the `env_file` entries of the services this manifest starts.
 *
 * @returns The candidate paths relative to the Compose project directory. Unreadable or
 *   invalid Compose files supply no service entries.
 */
export const FetchComposeEnvironmentFiles = operation({
  name: 'Projects.FetchComposeEnvironmentFiles',
  context: ({ manifest }: FetchComposeEnvironmentFilesInput) => ({ project: manifest.project.id }),
  process,
});

async function process({
  manifest,
  projectRoot,
}: FetchComposeEnvironmentFilesInput): Promise<string[]> {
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
