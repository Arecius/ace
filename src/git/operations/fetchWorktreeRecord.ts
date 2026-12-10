import { basename, dirname, join } from '@std/path';
import { operation } from '@/core/operation.ts';
import { commonDirectory } from '@/git/queries/commonDirectory.ts';
import { gitPointer } from '@/git/queries/gitPointer.ts';
import { recordedFolder } from '@/git/queries/recordedFolder.ts';
import { canonical, exists } from '@/infrastructure/paths.ts';

export type FetchWorktreeRecordInput = {
  // The repository's checkout.
  repository: string;
  folder: string;
};

export type WorktreeRecord = {
  // The folder, as its real path.
  folder: string;
  // Whether the folder's `.git` leads to a record that is there.
  linked: boolean;
  // The folder the record names; null when it names none.
  recorded: string | null;
  // Whether that folder is there.
  recordedPresent: boolean;
};

/**
 * Git.FetchWorktreeRecord: what the repository checked out at `repository` records for the
 * worktree whose `.git` is in `folder`: the record that `.git` names, under this repository's Git
 * directory, and the folder that record names back. Read from Git's files (gitrepository-layout):
 * a worktree's `.git` is a file naming its record under the repository's `worktrees/`, and the
 * record's `gitdir` names the worktree's `.git` back. Moving the repository breaks the first link;
 * moving a worktree, the second.
 *
 * @returns The record; null when the folder has no `.git` file, the repository is no checkout, or
 *   the `.git` leads to a record of another repository.
 */
export const FetchWorktreeRecord = operation({
  name: 'Git.FetchWorktreeRecord',
  context: ({ repository, folder }: FetchWorktreeRecordInput) => ({ repository, folder }),
  process,
});

async function process(input: FetchWorktreeRecordInput): Promise<WorktreeRecord | null> {
  const target = await gitPointer(input.folder);
  const common = target ? await commonDirectory(input.repository) : null;

  if (!target || !common) {
    return null;
  }

  const folder = await canonical(input.folder);
  const records = join(common, 'worktrees');
  const linked = await exists(target);

  if (linked && dirname(await canonical(target)) !== records) {
    return null;
  }

  const recorded = await recordedFolder(join(records, basename(target)));

  return {
    folder,
    linked,
    recorded,
    recordedPresent: recorded !== null && (await exists(recorded)),
  };
}
