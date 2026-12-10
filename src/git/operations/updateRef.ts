import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type UpdateRefInput = { git: Git; path: string; ref: string; commit: string };

/**
 * Git.UpdateRef: writes a ref in the repository at `path` to point at `commit`.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not update the ref; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const UpdateRef = operation({
  name: 'Git.UpdateRef',
  context: ({ path, ref, commit }: UpdateRefInput) => ({ path, ref, commit }),
  process,
});

async function process({ git, path, ref, commit }: UpdateRefInput): Promise<void> {
  await execute(git, path, ['-C', path, 'update-ref', ref, commit]);
}
