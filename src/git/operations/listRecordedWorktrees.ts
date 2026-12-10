import { join } from '@std/path';
import { operation } from '@/core/operation.ts';
import { commonDirectory } from '@/git/queries/commonDirectory.ts';
import { recordedFolder } from '@/git/queries/recordedFolder.ts';
import { recordNames } from '@/git/queries/recordNames.ts';

export type ListRecordedWorktreesInput = { checkout: string };

/**
 * Git.ListRecordedWorktrees: the worktree folders the repository checked out at `checkout`
 * records, deleted ones included, read from Git's files.
 *
 * @returns The folders; none when `checkout` is no checkout.
 */
export const ListRecordedWorktrees = operation({
  name: 'Git.ListRecordedWorktrees',
  context: ({ checkout }: ListRecordedWorktreesInput) => ({ checkout }),
  process,
});

async function process({ checkout }: ListRecordedWorktreesInput): Promise<string[]> {
  const common = await commonDirectory(checkout);
  const folders: string[] = [];

  for (const name of common ? await recordNames(common) : []) {
    const recorded = await recordedFolder(join(common as string, 'worktrees', name));

    if (recorded) {
      folders.push(recorded);
    }
  }

  return folders;
}
