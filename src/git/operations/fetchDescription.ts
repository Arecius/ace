import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type FetchDescriptionInput = {
  git: Git;
  path: string;
  commit: string;
  // Tag patterns to leave out of `git describe`.
  exclude?: string[];
};

/**
 * Git.FetchDescription: a human-readable version name for `commit` from `git describe`, falling
 * back to its abbreviated sha when no tag reaches it.
 *
 * @returns The description Git printed.
 * @error `git_failed`: Git could not describe the commit; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchDescription = operation({
  name: 'Git.FetchDescription',
  context: ({ path, commit }: FetchDescriptionInput) => ({ path, commit }),
  process,
});

function process({ git, path, commit, exclude = [] }: FetchDescriptionInput): Promise<string> {
  const exclusions = exclude.flatMap((pattern) => ['--exclude', pattern]);

  return execute(git, path, ['-C', path, 'describe', '--tags', '--always', ...exclusions, commit]);
}
