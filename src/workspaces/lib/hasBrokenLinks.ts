import type { WorktreeLink } from '@/workspaces/queries/worktreeLinks.ts';
import type { CopiedFile } from '@/workspaces/lib/definitionCopies.ts';

export type BrokenLinks = { worktrees: WorktreeLink[]; definitions: CopiedFile[] };

export function hasBrokenLinks({ worktrees, definitions }: BrokenLinks): boolean {
  return worktrees.length > 0 || definitions.length > 0;
}
