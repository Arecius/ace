import { basename, join } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';
import { upFrom } from '@/workspaces/lib/ownCheckout.ts';

// The top of the worktree of a named workspace whose project's folder is `folder`: the folder of
// the workspaces folder, named after the workspace and holding `.git`. `folder` itself for a project
// at the top of its repository, and for a folder workspace, which has no worktree.
export async function worktreeTop(
  folder: string,
  projectPath: string,
  workspaceName: string,
): Promise<string> {
  const top = upFrom(folder, projectPath);
  const below = top !== folder && basename(top) === workspaceName;

  return below && (await Deno.lstat(join(top, '.git')).catch(onSystemError(null))) ? top : folder;
}
