import { basename, resolve } from '@std/path';
import { FetchLocalSetting } from '@/git/operations/fetchLocalSetting.ts';
import { gitConfigBase } from '@/workspaces/queries/gitConfigBase.ts';
import type { Manifest } from '@/projects/schemas.ts';

// Where the named workspaces of a checkout live: what its own Git configuration says
// (`ace.workspacesRoot`, which tells two clones apart), else `workspaces.root`, else a sibling
// folder named after the project. A relative `workspaces.root` starts at the folder of ace.yaml.
// For a project below the top of its repository the Git setting starts at that top, and the
// sibling folder is the repository's, named after its folder: the workspace is a worktree of all of
// it.
export async function workspacesRoot(manifest: Manifest, projectRoot: string): Promise<string> {
  const top = await gitConfigBase(manifest, projectRoot);

  const configured = await FetchLocalSetting.execute({
    directory: projectRoot,
    section: 'ace',
    key: 'workspacesRoot',
  });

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
