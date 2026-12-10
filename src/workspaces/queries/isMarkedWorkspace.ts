import { basename } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { canonical } from '@/infrastructure/paths.ts';
import type { WorkspaceMarker } from '@/workspaces/marker.ts';
import { readWorkspaceMarker } from '@/workspaces/queries/readWorkspaceMarker.ts';

// Whether a folder is a folder workspace of a checkout (`projectRoot`, canonical): a marker that
// belongs to another project or checkout, or claims another name, makes none.
export async function isMarkedWorkspace(place: {
  project: string;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<boolean> {
  const { project, projectRoot, workspaceRoot } = place;
  const marker = await usableMarker(workspaceRoot);

  return (
    marker?.project === project &&
    marker.workspace === basename(workspaceRoot) &&
    (await canonical(marker.primaryRoot)) === projectRoot
  );
}

// The marker of a folder, or `null` when it has none or the one it has cannot be used.
async function usableMarker(folder: string): Promise<WorkspaceMarker | null> {
  try {
    return await readWorkspaceMarker(folder);
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}
