// A workspace's definition files are links to the project's, so it follows them. Ace's link leads to
// the same place in the project.
import { dirname, join, relative, resolve } from '@std/path';

export type Folders = { workspaceRoot: string; projectDirectory: string };

// Whether a link at `path` pointing at `target` leads to the same place in the project.
export function mirrors(path: string, target: string, folders: Folders): boolean {
  const { workspaceRoot, projectDirectory } = folders;

  return resolve(dirname(path), target) === join(projectDirectory, relative(workspaceRoot, path));
}
