import { checkoutAnchor } from '@/workspaces/lib/ownCheckout.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The folder `git config ace.workspacesRoot` starts at: the top of the repository for a project
// below it, else the folder of ace.yaml.
export async function gitConfigBase(manifest: Manifest, projectRoot: string): Promise<string> {
  const { manifest: checkout, projectPath } = await checkoutOf(manifest, projectRoot);

  return projectPath ? checkoutAnchor(checkout, projectRoot, projectPath) : projectRoot;
}
