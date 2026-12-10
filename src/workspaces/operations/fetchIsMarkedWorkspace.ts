import { operation } from '@/core/operation.ts';
import { isMarkedWorkspace } from '@/workspaces/queries/isMarkedWorkspace.ts';

type FetchIsMarkedWorkspaceInput = {
  project: string;
  // The main checkout, canonical.
  projectRoot: string;
  workspaceRoot: string;
};

/**
 * Workspaces.FetchIsMarkedWorkspace: whether a folder is a folder workspace of a checkout: its
 * marker names the project, the folder's own name and that checkout. A marker that cannot be used
 * makes none.
 *
 * @returns True when it is.
 */
export const FetchIsMarkedWorkspace = operation({
  name: 'Workspaces.FetchIsMarkedWorkspace',
  context: ({ project, workspaceRoot }: FetchIsMarkedWorkspaceInput) => ({
    project,
    folder: workspaceRoot,
  }),
  process: isMarkedWorkspace,
});
