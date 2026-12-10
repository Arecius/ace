import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { listNamedWorkspaces } from '@/workspaces/queries/listNamedWorkspaces.ts';

type ListNamedInput = { manifest: Manifest; projectRoot: string };

/**
 * Workspaces.ListNamed: the named workspaces of a checkout: the folders of its workspaces folder
 * that Git links to its repositories, and the folder workspaces whose marker names it.
 *
 * @returns Their names, in order.
 * @error `permission_required`: the workspaces folder cannot be read due to its permissions.
 * @error `workspace_marker_invalid`: the system refused to read the workspaces folder otherwise.
 */
export const ListNamed = operation({
  name: 'Workspaces.ListNamed',
  context: ({ manifest }: ListNamedInput) => ({ project: manifest.project.id }),
  validate(input) {
    return listNamedWorkspaces(input);
  },
  process(_input, names) {
    return names;
  },
});
