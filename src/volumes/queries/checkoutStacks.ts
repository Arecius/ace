// Which stacks are this checkout's own, told from their names alone: a name hashes the folder of the
// workspace, so no checkout elsewhere answers to the names of this one's folders.
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeNamePrefix, composeProjectName, slug } from '@/projects/lib/composeName.ts';
import { listNamedWorkspaces } from '@/projects/namedWorkspaces.ts';
import { otherCheckouts } from '@/projects/queries/otherCheckouts.ts';
import type { Manifest } from '@/projects/schemas.ts';

// Of these stack names, those of the checkout's default workspace and of folders of its workspaces
// folder. Where another checkout uses that folder too, only of a workspace this one has or records.
export async function checkoutStacks(
  place: { manifest: Manifest; projectRoot: string },
  stacks: string[],
): Promise<Set<string>> {
  const project = place.manifest.project.id;
  const projectRoot = await canonical(place.projectRoot);
  const others = await otherCheckouts(place);
  const held = await listNamedWorkspaces(place);
  const own = new Set<string>();

  for (const stack of stacks.filter((name) => !others.stacks.has(name))) {
    // The workspace part of the name, which is the workspace's name cut to a length.
    const part = stack.slice(composeNamePrefix(project).length).replace(/-[0-9a-f]{8}$/, '');
    const names = [...new Set([part, ...held, ...others.recorded])];

    const folders =
      part === 'default'
        ? [['default', projectRoot]]
        : names
            .filter((name) => slug(name) === part)
            .filter((name) => !others.shared || held.includes(name) || others.recorded.has(name))
            .map((name) => [name, join(others.root, name)]);

    for (const [workspace, folder] of folders) {
      if ((await stackName(project, workspace, folder)) === stack) {
        own.add(stack);
      }
    }
  }

  return own;
}

async function stackName(project: string, workspace: string, folder: string) {
  try {
    return await composeProjectName({ project, workspace, folder });
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}
