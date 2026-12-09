import { join } from '@std/path';

// The folder of a named workspace's project in the workspaces folder: below the worktree's top for
// a project below the top of its repository, the workspace's own folder otherwise and for a folder
// workspace, which has no worktree.
export async function workspaceFolder(
  root: string,
  name: string,
  projectPath: string,
): Promise<string> {
  const folder = join(root, name);
  const worktree = projectPath && (await Deno.lstat(join(folder, '.git')).catch(() => null));

  return worktree ? join(folder, projectPath) : folder;
}
