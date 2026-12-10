import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { ownWorkspacesRoot } from '@/workspaces/lib/ownWorkspacesRoot.ts';
import { gitConfigBase } from '@/workspaces/queries/gitConfigBase.ts';

type FetchSuggestedRootInput = {
  manifest: Manifest;
  projectRoot: string;
  // The workspaces folder this checkout shares with another.
  shared: string;
};

/**
 * Workspaces.FetchSuggestedRoot: what `git config ace.workspacesRoot` can be set to for a checkout
 * to have a workspaces folder of its own, from where that setting starts.
 *
 * @returns The value to set, relative to where the setting starts.
 */
export const FetchSuggestedRoot = operation({
  name: 'Workspaces.FetchSuggestedRoot',
  context: ({ manifest }: FetchSuggestedRootInput) => ({ project: manifest.project.id }),
  async process({ manifest, projectRoot, shared }) {
    return ownWorkspacesRoot(await gitConfigBase(manifest, projectRoot), shared);
  },
});
