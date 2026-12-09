import { operation } from '@/core/operation.ts';
import { type Git, probe } from '@/git/lib/client.ts';

export type FetchRefExistsInput = { git: Git; path: string; ref: string };

/**
 * Git.FetchRefExists: whether the exact full ref `ref` exists in the repository at `path`.
 *
 * @returns True when it exists.
 * @error `git_failed`: Git could not verify the ref; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchRefExists = operation({
  name: 'Git.FetchRefExists',
  context: ({ path, ref }: FetchRefExistsInput) => ({ path, ref }),
  process,
});

async function process({ git, path, ref }: FetchRefExistsInput): Promise<boolean> {
  const found = await probe(git, path, ['-C', path, 'show-ref', '--verify', ref]);

  return found !== null;
}
