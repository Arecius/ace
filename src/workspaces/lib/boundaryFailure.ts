import { systemErrorId } from '@/core/systemError.ts';

// The refusal for a workspace marker or workspaces folder the system would not let Ace read.
export function boundaryFailure(error: unknown): string {
  return systemErrorId(error, 'workspace_marker_invalid');
}
