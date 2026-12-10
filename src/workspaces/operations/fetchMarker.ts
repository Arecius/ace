import { operation } from '@/core/operation.ts';
import type { WorkspaceMarker } from '@/workspaces/marker.ts';
import { readWorkspaceMarker } from '@/workspaces/queries/readWorkspaceMarker.ts';

type FetchMarkerInput = { folder: string };

/**
 * Workspaces.FetchMarker: the marker of a folder workspace, which names its project, its name and
 * its main checkout.
 *
 * @returns The marker; null when the folder has none.
 * @error `workspace_marker_invalid`: the marker is not one Ace can use, or the system refused to
 *   read it.
 * @error `permission_required`: the marker cannot be read due to its permissions.
 */
export const FetchMarker = operation({
  name: 'Workspaces.FetchMarker',
  context: ({ folder }: FetchMarkerInput) => ({ folder }),
  validate({ folder }): Promise<WorkspaceMarker | null> {
    return readWorkspaceMarker(folder);
  },
  process(_input, marker) {
    return marker;
  },
});
