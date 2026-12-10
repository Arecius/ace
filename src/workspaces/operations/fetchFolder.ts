import { operation } from '@/core/operation.ts';
import { workspaceFolder } from '@/workspaces/queries/workspaceFolder.ts';

type FetchFolderInput = {
  // The workspaces folder, from `Workspaces.FetchRoot`.
  root: string;
  name: string;
  // The project's path from the top of its repository, from `Workspaces.FetchCheckout`.
  projectPath: string;
};

/**
 * Workspaces.FetchFolder: the folder of a named workspace's project in the workspaces folder: below
 * the top of the workspace's worktree for a project below the top of its repository.
 *
 * @returns The folder.
 */
export const FetchFolder = operation({
  name: 'Workspaces.FetchFolder',
  context: ({ name }: FetchFolderInput) => ({ workspace: name }),
  process({ root, name, projectPath }) {
    return workspaceFolder(root, name, projectPath);
  },
});
