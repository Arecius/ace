import { isAbsolute, join, resolve } from '@std/path';
import { z } from 'zod';
import { canonical } from '@/infrastructure/paths.ts';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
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

function boundaryFailure(error: unknown): string {
  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  if (isSystemError(error)) {
    return 'workspace_marker_invalid';
  }

  throw error;
}

// `null` when the folder has no marker file; a failure when the file exists but cannot be used.
export async function readWorkspaceMarker(
  folder: string,
): Promise<OperationResult<WorkspaceMarker | null>> {
  let contents: string;

  try {
    contents = await Deno.readTextFile(join(folder, '.ace', 'workspace.json'));
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? succeed(null) : fail(boundaryFailure(error));
  }

  try {
    const marker = WorkspaceMarkerSchema.safeParse(JSON.parse(contents));

    return marker.success ? succeed(marker.data) : fail('workspace_marker_invalid');
  } catch {
    return fail('workspace_marker_invalid');
  }
}

// Where the named workspaces of a project live: `workspaces.root` or a sibling folder.
export function workspacesRoot(manifest: Manifest, projectRoot: string): string {
  return resolve(projectRoot, manifest.workspaces.root ?? `../${manifest.project.id}-workspaces`);
}

export async function listNamedWorkspaces({
  manifest,
  projectRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
}): Promise<OperationResult<string[]>> {
  const root = workspacesRoot(manifest, projectRoot);

  const names: string[] = [];

  try {
    const primaryRoot = await canonical(projectRoot);

    for await (const entry of Deno.readDir(root)) {
      const marker = entry.isDirectory
        ? await readWorkspaceMarker(join(root, entry.name))
        : fail('workspace_marker_invalid');

      // A folder without a usable marker, or one that belongs to another project or checkout, or
      // claims another name, is not a workspace of this project.
      if (
        marker.success &&
        marker.data?.project === manifest.project.id &&
        marker.data.workspace === entry.name &&
        (await canonical(marker.data.primaryRoot)) === primaryRoot
      ) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    return error instanceof Deno.errors.NotFound ? succeed([]) : fail(boundaryFailure(error));
  }

  return succeed(names.sort());
}
