import { operation } from '@/core/operation.ts';
import { type Git, runGit, splitEntries } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

export type ListFilesNamedInput = { git: Git; path: string; name: string };

/**
 * Git.ListFilesNamed: the files of a checkout with this name, at any depth, that Git tracks or
 * would add, as paths from the checkout. One listing.
 *
 * @returns The paths; null when the folder is not in a Git repository.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListFilesNamed = operation({
  name: 'Git.ListFilesNamed',
  context: ({ path, name }: ListFilesNamedInput) => ({ path, name }),
  process,
});

async function process({ git, path, name }: ListFilesNamedInput): Promise<string[] | null> {
  const listed = await runGit(git, path, [
    '-C',
    path,
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    `:(glob)**/${name}`,
  ]);

  return processSucceeded(listed) ? [...new Set(splitEntries(listed.stdout))] : null;
}
