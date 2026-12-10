import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type ListLocalTagsHoldingInput = { git: Git; path: string; commit: string };

/**
 * Git.ListLocalTagsHolding: the plain names of the local tags whose history holds `commit`.
 *
 * @returns The tag names, in Git's order.
 * @error `git_failed`: Git could not inspect the tags; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListLocalTagsHolding = operation({
  name: 'Git.ListLocalTagsHolding',
  context: ({ path, commit }: ListLocalTagsHoldingInput) => ({ path, commit }),
  process,
});

async function process({ git, path, commit }: ListLocalTagsHoldingInput): Promise<string[]> {
  const listed = await execute(git, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname:strip=2)',
    `--contains=${commit}`,
    'refs/tags/',
  ]);

  return listed.split('\n').filter(Boolean);
}
