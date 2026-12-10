import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';

type FetchRootInput = { manifest: Manifest; projectRoot: string };

/**
 * Workspaces.FetchRoot: where the named workspaces of a checkout live: its own Git setting
 * `ace.workspacesRoot`, else `workspaces.root`, else the folder next to it named after it.
 *
 * @returns The workspaces folder.
 */
export const FetchRoot = operation({
  name: 'Workspaces.FetchRoot',
  context: ({ manifest }: FetchRootInput) => ({ project: manifest.project.id }),
  process({ manifest, projectRoot }) {
    return workspacesRoot(manifest, projectRoot);
  },
});
