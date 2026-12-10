import { operation } from '@/core/operation.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { type BrokenLinks, hasBrokenLinks } from '@/workspaces/lib/hasBrokenLinks.ts';
import { brokenLinks } from '@/workspaces/queries/brokenLinks.ts';

type FetchBrokenLinksInput = Pick<ResolveOutput, 'manifest' | 'projectRoot' | 'workspaceRoot'>;

/**
 * Workspaces.FetchBrokenLinks: checks which worktree and definition links need repair.
 *
 * @returns The broken links, or null when the workspace needs no link repair.
 */
export const FetchBrokenLinks = operation({
  name: 'Workspaces.FetchBrokenLinks',
  context: ({ manifest }: FetchBrokenLinksInput) => ({ project: manifest.project.id }),
  async process(place): Promise<BrokenLinks | null> {
    const found = await brokenLinks(place);

    return hasBrokenLinks(found) ? found : null;
  },
});
