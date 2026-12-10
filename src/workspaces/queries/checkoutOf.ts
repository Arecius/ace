import { declaresRepositories, withOwnCheckout } from '@/workspaces/lib/ownCheckout.ts';
import { FetchRepositoryPlace } from '@/git/operations/fetchRepositoryPlace.ts';
import type { Manifest } from '@/projects/schemas.ts';

// The manifest by the own-checkout rule (`lib/ownCheckout.ts`), with the project's path from the
// top of its repository: `''` at the top, and for a project that declares repositories, asks for
// folder workspaces or is in none.
export async function checkoutOf(
  manifest: Manifest,
  projectRoot: string,
): Promise<{ manifest: Manifest; projectPath: string }> {
  if (declaresRepositories(manifest) || manifest.workspaces.mode === 'directory') {
    return { manifest, projectPath: '' };
  }

  const place = await FetchRepositoryPlace.execute({ folder: projectRoot });

  return place
    ? { manifest: withOwnCheckout(manifest), projectPath: place.projectPath }
    : { manifest, projectPath: '' };
}
