import { join } from '@std/path';
import type { RejectionError } from '@/core/operation.ts';
import { Rejection } from '@/core/operation.ts';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import { refusalOr } from '@/diagnostics/lib/refusalOr.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { readWorkspaceMarker } from '@/projects/queries/readWorkspaceMarker.ts';

type InvalidMarker = NonNullable<DoctorOutput['project']>['invalidMarkers'][number];

// `workspaces`: the names that are workspaces, whose marker, if any, nothing reads.
type Markers = { project: string; projectRoot: string; root: string; workspaces: string[] };

// Folders that carry a marker no workspace can use: unreadable, or naming another workspace.
export async function invalidMarkersIn(
  markers: Markers,
  listFailed: boolean,
): Promise<InvalidMarker[]> {
  const { projectRoot, root } = markers;
  const invalid: InvalidMarker[] = [];

  try {
    const primaryRoot = await canonical(projectRoot);

    for await (const entry of listFailed ? [] : Deno.readDir(root)) {
      if (entry.isDirectory && !markers.workspaces.includes(entry.name)) {
        const folder = join(root, entry.name);
        const error = await markerError({ ...markers, primaryRoot }, entry.name, folder);

        if (error) {
          invalid.push({ folder, error });
        }
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  return invalid;
}

// Why the marker of a workspace folder is no good, or null when it is, or when there is none.
async function markerError(
  expected: { project: string; primaryRoot: string },
  workspace: string,
  folder: string,
): Promise<RejectionError | null> {
  const marker = await refusalOr(readWorkspaceMarker(folder));

  if (marker instanceof Rejection) {
    return marker.errors[0];
  }

  if (
    marker &&
    (marker.workspace !== workspace ||
      marker.project !== expected.project ||
      (await canonical(marker.primaryRoot)) !== expected.primaryRoot)
  ) {
    return { id: 'workspace_marker_mismatch' };
  }

  return null;
}
