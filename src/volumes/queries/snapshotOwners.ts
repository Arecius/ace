// Whose a seed snapshot is. Ace labels each one with the folder of the checkout that made it; one
// made without the label is told from its stack name (`checkoutStacks`).
import { canonical } from '@/infrastructure/paths.ts';
import { checkoutStacks } from '@/volumes/queries/checkoutStacks.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { manifestIn } from '@/projects/worktreeWorkspaces.ts';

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
    } else if ((await manifestIn(checkout))?.project.id !== place.manifest.project.id) {
      gone.add(name);
    }
  }

  return { own, gone };
}
