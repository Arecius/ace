import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchFolderExistsInput = { git: Git; path: string; commit: string; folder: string };

/**
 * Git.FetchFolderExists: whether a commit has a folder, or a link standing for one.
 *
 * @returns True when it has.
 * @error `git_failed`: Git could not read the commit; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchFolderExists = operation({
  name: 'Git.FetchFolderExists',
  context: ({ path, commit, folder }: FetchFolderExistsInput) => ({ path, commit, folder }),
  process,
});

async function process({ git, path, commit, folder }: FetchFolderExistsInput): Promise<boolean> {
  const listed = await execute(git, path, ['-C', path, 'ls-tree', commit, '--', folder]);

  const [mode, type] = listed.split(/\s+/);

  return type === 'tree' || mode === '120000';
}
