import { basename, isAbsolute, join, resolve } from '@std/path';
import { z } from 'zod';
import { reject } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import { localSetting } from '@/infrastructure/gitConfig.ts';
import { checkoutAnchor, checkoutOf } from '@/projects/ownCheckout.ts';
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

// Where the named workspaces of a checkout live: what its own Git configuration says
// (`ace.workspacesRoot`, which tells two clones apart), else `workspaces.root`, else a sibling
// folder named after the project. A relative `workspaces.root` starts at the folder of ace.yaml.
// For a project below the top of its repository the Git setting starts at that top, and the
// sibling folder is the repository's, named after its folder: the workspace is a worktree of all of
// it.
export async function workspacesRoot(manifest: Manifest, projectRoot: string): Promise<string> {
  const top = await gitConfigBase(manifest, projectRoot);
  const configured = await localSetting(projectRoot, 'ace', 'workspacesRoot');

  if (configured) {
    return resolve(top, configured);
  }

  if (manifest.workspaces.root) {
    return resolve(projectRoot, manifest.workspaces.root);
  }

  return top === projectRoot
    ? resolve(projectRoot, `../${manifest.project.id}-workspaces`)
    : resolve(top, `../${basename(top)}-workspaces`);
}

// The folder `git config ace.workspacesRoot` starts at: the top of the repository for a project
// below it, else the folder of ace.yaml.
export async function gitConfigBase(manifest: Manifest, projectRoot: string): Promise<string> {
  const { manifest: checkout, projectPath } = await checkoutOf(manifest, projectRoot);

  return projectPath ? checkoutAnchor(checkout, projectRoot, projectPath) : projectRoot;
}
