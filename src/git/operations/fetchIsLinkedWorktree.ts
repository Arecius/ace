import { join } from '@std/path';
import { operation } from '@/core/operation.ts';
import { gitPointer } from '@/git/queries/gitPointer.ts';
import { exists } from '@/infrastructure/paths.ts';

export type FetchIsLinkedWorktreeInput = { folder: string };

/**
 * Git.FetchIsLinkedWorktree: whether a folder is a linked worktree, as far as Git's files tell:
 * its `.git` names the folder Git keeps for one, or nothing that is there.
 *
 * @returns True when it is.
 */
export const FetchIsLinkedWorktree = operation({
  name: 'Git.FetchIsLinkedWorktree',
  context: ({ folder }: FetchIsLinkedWorktreeInput) => ({ folder }),
  process,
});

async function process({ folder }: FetchIsLinkedWorktreeInput): Promise<boolean> {
  const target = await gitPointer(folder);

  if (!target) {
    return false;
  }

  const found = await exists(target);
  const linked = await exists(join(target, 'commondir'));

  return !found || linked;
}
