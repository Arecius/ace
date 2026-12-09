import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchFileModeInput = { git: Git; path: string; commit: string; file: string };

/**
 * Git.FetchFileMode: the mode of a file at a commit, as Git records it (`100755`).
 *
 * @returns The mode; null when the commit has no file at that path.
 * @error `git_failed`: Git could not read the commit; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchFileMode = operation({
  name: 'Git.FetchFileMode',
  context: ({ path, commit, file }: FetchFileModeInput) => ({ path, commit, file }),
  process,
});

async function process({ git, path, commit, file }: FetchFileModeInput): Promise<string | null> {
  const listed = await execute(git, path, ['-C', path, 'ls-tree', commit, '--', file]);

  const [mode, type] = listed.split(/\s+/);

  return type === 'blob' ? mode : null;
}
