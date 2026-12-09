import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type DeleteRefInput = { git: Git; path: string; ref: string };

/**
 * Git.DeleteRef: removes a ref from the repository at `path`.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not delete the ref; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const DeleteRef = operation({
  name: 'Git.DeleteRef',
  context: ({ path, ref }: DeleteRefInput) => ({ path, ref }),
  process,
});

async function process({ git, path, ref }: DeleteRefInput): Promise<void> {
  await execute(git, path, ['-C', path, 'update-ref', '-d', ref]);
}
