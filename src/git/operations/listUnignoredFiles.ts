import { operation } from '@/core/operation.ts';
import { execute, type Git, splitEntries } from '@/git/lib/client.ts';

export type ListUnignoredFilesInput = { git: Git; path: string; files: string[] };

/**
 * Git.ListUnignoredFiles: those of the files, relative to the checkout at `path`, that Git neither
 * tracks nor ignores.
 *
 * @returns Those files; none when none was given.
 * @error `git_failed`: Git could not list them; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListUnignoredFiles = operation({
  name: 'Git.ListUnignoredFiles',
  context: ({ path }: ListUnignoredFilesInput) => ({ path }),
  process,
});

async function process({ git, path, files }: ListUnignoredFilesInput): Promise<string[]> {
  if (!files.length) {
    return [];
  }

  const listed = await execute(git, path, [
    '-C',
    path,
    '--literal-pathspecs',
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
    '--',
    ...files,
  ]);

  return splitEntries(listed);
}
