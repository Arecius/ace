import { join, resolve } from '@std/path';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import { onSystemError } from '@/core/systemError.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchIsMarkedWorkspace } from '@/workspaces/operations/fetchIsMarkedWorkspace.ts';

type OldWorkspaces = NonNullable<DoctorOutput['project']>['oldWorkspaces'];

// `root`: the workspaces folder in use, canonical.
type Place = { project: string; projectRoot: string; root: string };

// A project below the top of its repository had folder workspaces next to its own folder before it
// used worktrees. Nothing lists that folder any more, unless it is still the workspaces folder.
export async function oldFolderWorkspaces(place: Place): Promise<OldWorkspaces> {
  const { project, projectRoot, root } = place;
  const folder = resolve(projectRoot, `../${project}-workspaces`);
  const entries = await Array.fromAsync(Deno.readDir(folder)).catch(onSystemError([]));

  if (!entries.length || (await canonical(folder)) === root) {
    return undefined;
  }

  const workspaces: string[] = [];

  for (const { name, isDirectory } of entries) {
    const workspaceRoot = join(folder, name);

    if (
      isDirectory &&
      (await FetchIsMarkedWorkspace.execute({ project, projectRoot, workspaceRoot }))
    ) {
      workspaces.push(name);
    }
  }

  return workspaces.length
    ? { id: 'workspaces_old_folder', folder, workspaces: workspaces.sort() }
    : undefined;
}
