import { dirname, join, relative, resolve } from '@std/path';
import { operation } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';

export type FetchRepositoryPlaceInput = { folder: string };

export type RepositoryPlace = { top: string; projectPath: string };

/**
 * Git.FetchRepositoryPlace: the Git repository a folder is in: its top, the nearest folder up
 * holding `.git` (a folder, or a file in a linked worktree), and the folder's path from there, `''`
 * at the top. Read from the filesystem only.
 *
 * @returns The top and the path, or null when no folder up holds `.git`.
 */
export const FetchRepositoryPlace = operation({
  name: 'Git.FetchRepositoryPlace',
  context: ({ folder }: FetchRepositoryPlaceInput) => ({ folder }),
  process,
});

async function process({ folder }: FetchRepositoryPlaceInput): Promise<RepositoryPlace | null> {
  let top = resolve(folder);

  while (!(await Deno.stat(join(top, '.git')).catch(onSystemError(null)))) {
    const parent = dirname(top);

    if (parent === top) {
      return null;
    }

    top = parent;
  }

  return { top, projectPath: relative(top, resolve(folder)) };
}
