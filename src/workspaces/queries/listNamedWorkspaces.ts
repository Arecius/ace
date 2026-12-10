import { basename, join } from '@std/path';
import { reject } from '@/core/operation.ts';
import { canonical, folderEntries } from '@/infrastructure/paths.ts';
import { boundaryFailure } from '@/workspaces/lib/boundaryFailure.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';
import { isMarkedWorkspace } from '@/workspaces/queries/isMarkedWorkspace.ts';
import { worktreeLinks } from '@/workspaces/queries/worktreeLinks.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The workspaces of a project: the folders of its workspaces folder, named by themselves, that Git
// links to its repositories, and the folder workspaces whose marker names it.
export async function listNamedWorkspaces({
  manifest,
  projectRoot,
}: {
  manifest: Manifest;
  projectRoot: string;
}): Promise<string[]> {
  const root = await workspacesRoot(manifest, projectRoot);

  const names: string[] = [];

  try {
    const primaryRoot = await canonical(projectRoot);

    for (const entry of await folderEntries(root)) {
      const folder = join(root, entry.name);
      const place = { manifest, projectRoot: primaryRoot, workspaceRoot: folder };

      if (entry.isDirectory && (await isWorkspace(place))) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    return reject(boundaryFailure(error));
  }

  return names.sort();
}

async function isWorkspace(place: {
  manifest: Manifest;
  projectRoot: string;
  workspaceRoot: string;
}): Promise<boolean> {
  const { manifest, projectRoot, workspaceRoot } = place;
  const name = basename(workspaceRoot);

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(name).success) {
    return false;
  }

  if ((await worktreeLinks(place)).length) {
    return true;
  }

  return isMarkedWorkspace({ project: manifest.project.id, projectRoot, workspaceRoot });
}
