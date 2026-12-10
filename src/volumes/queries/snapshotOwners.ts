// Whose a seed snapshot is. Ace labels each one with the folder of the checkout that made it; one
// made without the label is told from its stack name (`checkoutStacks`).
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';
import { listNamedWorkspaces } from '@/projects/queries/listNamedWorkspaces.ts';
import { otherCheckouts } from '@/projects/queries/otherCheckouts.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { FetchManifest } from '@/projects/operations/fetchManifest.ts';

// `checkout` is the label; empty on a snapshot without it.
export type Snapshot = { name: string; stack: string; checkout: string };

// By name: `own` are this checkout's; `gone` were made by a checkout that is not at its folder any
// more, so nothing says whose they are now. The rest are another checkout's.
export type Ownership = { own: Set<string>; gone: Set<string> };

export async function snapshotOwners(
  place: { manifest: Manifest; projectRoot: string },
  snapshots: Snapshot[],
): Promise<Ownership> {
  const here = await canonical(place.projectRoot);
  const unlabelled = snapshots.filter(({ checkout }) => !checkout);

  const stacks = unlabelled.length
    ? await checkoutStacks(place, [...new Set(unlabelled.map(({ stack }) => stack))])
    : new Set<string>();

  const own = new Set(unlabelled.filter(({ stack }) => stacks.has(stack)).map(({ name }) => name));
  const gone = new Set<string>();

  for (const { name, checkout } of snapshots.filter((snapshot) => snapshot.checkout)) {
    if (checkout === here) {
      own.add(name);
    } else if (
      (await FetchManifest.execute({ folder: checkout }))?.project.id !== place.manifest.project.id
    ) {
      gone.add(name);
    }
  }

  return { own, gone };
}

// Which stacks are this checkout's own, told from their names alone: a name hashes the folder of the
// workspace, so no checkout elsewhere answers to the names of this one's folders. Of these stack
// names, those of the checkout's default workspace and of folders of its workspaces folder. Where
// another checkout uses that folder too, only of a workspace this one has or records.
async function checkoutStacks(
  place: { manifest: Manifest; projectRoot: string },
  stacks: string[],
): Promise<Set<string>> {
  const project = place.manifest.project.id;
  const projectRoot = await canonical(place.projectRoot);
  const others = await otherCheckouts(place);
  const held = await listNamedWorkspaces(place);
  const own = new Set<string>();

  for (const stack of stacks.filter((name) => !others.stacks.has(name))) {
    const { workspacePart, matchingWorkspaces } = await FetchComposeNameMatch.execute({
      project,
      stack,
      workspaces: [...held, ...others.recorded],
      tryWorkspacePart: true,
    });

    const folders =
      workspacePart === 'default'
        ? [['default', projectRoot]]
        : matchingWorkspaces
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
    return await FetchComposeName.execute({ project, workspace, folder });
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}
