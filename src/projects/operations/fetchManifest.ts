import { operation } from '@/core/operation.ts';
import { manifestIn } from '@/projects/queries/manifestIn.ts';

type FetchManifestInput = { folder: string };

/**
 * Projects.FetchManifest: reads ace.yaml from the given folder and checks its schema.
 *
 * @returns The manifest, or null when it is absent, unreadable, or invalid.
 */
export const FetchManifest = operation({
  name: 'Projects.FetchManifest',
  process({ folder }: FetchManifestInput) {
    return manifestIn(folder);
  },
});
