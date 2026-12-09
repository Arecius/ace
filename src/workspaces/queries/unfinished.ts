import { join } from '@std/path';
import { exists } from '@/infrastructure/paths.ts';

// Whether creating the workspace stopped before its end: the ignore file of Ace's folder, written
// last, is not there. A folder with a marker, which earlier versions wrote after it, was finished.
export async function unfinished(workspaceRoot: string): Promise<boolean> {
  const folder = join(workspaceRoot, '.ace');

  return (
    !(await exists(join(folder, '.gitignore'))) && !(await exists(join(folder, 'workspace.json')))
  );
}
