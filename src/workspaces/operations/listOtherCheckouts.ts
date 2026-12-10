import { operation } from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { type OtherCheckouts, otherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';

type ListOtherCheckoutsInput = { manifest: Manifest; projectRoot: string };

/**
 * Workspaces.ListOtherCheckouts: the other checkouts of the project that keep workspaces in this
 * checkout's workspaces folder, read from Git's links and the folder workspaces' markers.
 *
 * @returns The workspaces folder, whether it is shared, those checkouts, and their workspaces and
 *   stacks.
 */
export const ListOtherCheckouts = operation({
  name: 'Workspaces.ListOtherCheckouts',
  context: ({ manifest }: ListOtherCheckoutsInput) => ({ project: manifest.project.id }),
  process(input): Promise<OtherCheckouts> {
    return otherCheckouts(input);
  },
});
