import { isSystemError } from '@/core/systemError.ts';

// The refusal for a workspace marker or workspaces folder the system would not let Ace read.
export function boundaryFailure(error: unknown): string {
  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  if (isSystemError(error)) {
    return 'workspace_marker_invalid';
  }

  throw error;
}
