import type { WorktreeRecord } from '@/git/operations/fetchWorktreeRecord.ts';

// `broken`: one of the two links no longer leads to the other, until Git repairs them.
export type OwnWorktree = { broken: boolean };

// Whether the folder Git's `record` is about is a worktree of that repository. The folder's name
// does not make it one: the repository must record it, or record a folder that is gone while the
// folder's `.git` still leads to the record or the gone folder ends with `place`, as after a move.
// `place` is the last segments of the folder's path, which a worktree keeps when its parents move.
// A copy of a worktree is not one.
export function ownWorktree(record: WorktreeRecord | null, place: string): OwnWorktree | null {
  if (!record) {
    return null;
  }

  const { folder, linked, recorded, recordedPresent } = record;

  if (recorded === folder) {
    return { broken: !linked };
  }

  // Moved: the folder Git recorded is gone.
  if (recorded && !recordedPresent && (linked || endsWith(recorded, place))) {
    return { broken: true };
  }

  return null;
}

function endsWith(path: string, place: string): boolean {
  return path === place || path.endsWith(`/${place}`);
}
