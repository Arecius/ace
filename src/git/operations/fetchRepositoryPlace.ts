import { dirname, join, relative, resolve } from '@std/path';
import { onSystemError } from '@/core/systemError.ts';

// The Git repository a folder is in: its top, the nearest folder up holding `.git` (a folder, or a
// file in a linked worktree), and the folder's path from there, `''` at the top. Read from the
// filesystem only; null when no folder up holds `.git`.
export async function repositoryPlace(
  folder: string,
): Promise<{ top: string; projectPath: string } | null> {
  let top = resolve(folder);

  while (!(await Deno.stat(join(top, '.git')).catch(onSystemError(null)))) {
    const parent = dirname(top);

    if (parent === top) {
      return null;
    }

    top = parent;
  }

  return { top, projectPath: relative(top, resolve(folder)) };
}
