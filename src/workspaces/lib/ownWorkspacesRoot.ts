import { basename, resolve } from '@std/path';

// What `git config ace.workspacesRoot` can be set to for a checkout to have a folder of its own,
// named after the folder it is in.
export function ownWorkspacesRoot(projectRoot: string, shared: string): string {
  const name = basename(projectRoot);
  const suggested = `../${name}-workspaces`;

  return resolve(projectRoot, suggested) === shared ? `../${name}-own-workspaces` : suggested;
}
