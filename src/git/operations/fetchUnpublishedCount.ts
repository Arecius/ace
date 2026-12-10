import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchUnpublishedCountInput = { git: Git; path: string };

/**
 * Git.FetchUnpublishedCount: how many commits of the checked-out branch no other branch, local or
 * remote, contains.
 *
 * @returns The count.
 * @error `git_failed`: Git could not read the checkout; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchUnpublishedCount = operation({
  name: 'Git.FetchUnpublishedCount',
  context: ({ path }: FetchUnpublishedCountInput) => ({ path }),
  process,
});

async function process({ git, path }: FetchUnpublishedCountInput): Promise<number> {
  const branch = await execute(git, path, ['-C', path, 'branch', '--show-current']);

  const counted = await execute(git, path, [
    '-C',
    path,
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    ...(branch ? [`--exclude=${branch}`] : []),
    '--branches',
    '--remotes',
  ]);

  return Number(counted);
}
