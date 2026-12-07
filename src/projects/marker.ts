import { isAbsolute, join, resolve } from '@std/path';
import { z } from 'zod';
import { reject } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The marker of a named workspace: it names the project and workspace itself, so nothing else is
// needed to interpret it.
export const WorkspaceMarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  project: z.string().min(1),
  workspace: z
    .string()
    .regex(/^[a-z][a-z0-9_-]{0,39}$/)
    .refine((value) => value !== 'default'),
  primaryRoot: z.string().refine((value) => isAbsolute(value) && !value.includes('\0')),
});

export type WorkspaceMarker = z.infer<typeof WorkspaceMarkerSchema>;

export function boundaryFailure(error: unknown): string {
  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  if (isSystemError(error)) {
    return 'workspace_marker_invalid';
  }

  throw error;
}

// `null` when the folder has no marker file; a rejection when the file exists but cannot be used.
export async function readWorkspaceMarker(folder: string): Promise<WorkspaceMarker | null> {
  let contents: string;

  try {
    contents = await Deno.readTextFile(join(folder, '.ace', 'workspace.json'));
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? null : reject(boundaryFailure(error));
  }

  const marker = WorkspaceMarkerSchema.safeParse(parsedJson(contents));

  return marker.success ? marker.data : reject('workspace_marker_invalid');
}

function parsedJson(contents: string): unknown {
  try {
    return JSON.parse(contents);
  } catch {
    return reject('workspace_marker_invalid');
  }
}

// Where the named workspaces of a project live: `workspaces.root` or a sibling folder.
export function workspacesRoot(manifest: Manifest, projectRoot: string): string {
  return resolve(projectRoot, manifest.workspaces.root ?? `../${manifest.project.id}-workspaces`);
}
