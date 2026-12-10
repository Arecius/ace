import type { UnknownSnapshot } from '@/volumes/operations/listUnusedSnapshots.ts';

// A seed snapshot nobody is known to own, for the person to decide about.
export function unknownSnapshotLine({ snapshot, checkout, command }: UnknownSnapshot): string {
  return `Seed snapshot of unknown owner, left alone: ${snapshot}, made by the checkout at ${checkout}, where no checkout of this project is now. Delete it with: ${command}`;
}
