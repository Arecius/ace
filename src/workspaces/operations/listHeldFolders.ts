import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { listHeldFolders } from '@/workspaces/queries/listHeldFolders.ts';

type ListHeldFoldersInput = { manifest: Manifest; projectRoot: string };

/**
 * Workspaces.ListHeldFolders: reads the folders that still hold a workspace of any checkout.
 *
 * @returns Folder names in order, including folders with an unreadable workspace marker.
 * @error `permission_required`: the workspace root cannot be read due to its permissions.
 * @error `workspace_marker_invalid`: the system could not enumerate the workspace root.
 */
export const ListHeldFolders = operation({
  name: 'Workspaces.ListHeldFolders',
  context: ({ manifest }: ListHeldFoldersInput) => ({ project: manifest.project.id }),
  validate(input) {
    return listHeldFolders(input);
  },
  process(_input, names) {
    return names;
  },
});
