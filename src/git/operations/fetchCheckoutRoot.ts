import { operation } from '@/core/operation.ts';
import { type Git, launchGit, requireSupportedGit } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

export type FetchCheckoutRootInput = { git: Git; path: string };

/**
 * Git.FetchCheckoutRoot: the top of the checkout holding a folder. Asking whether there is a
 * repository needs no particular Git; using the one found does.
 *
 * @returns The top's path; null when the folder is in no Git repository.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchCheckoutRoot = operation({
  name: 'Git.FetchCheckoutRoot',
  context: ({ path }: FetchCheckoutRootInput) => ({ path }),
  process,
});

async function process({ git, path }: FetchCheckoutRootInput): Promise<string | null> {
  const listed = await launchGit(git, path, ['-C', path, 'rev-parse', '--show-toplevel']);

  if (!processSucceeded(listed)) {
    return null;
  }

  await requireSupportedGit(git, path);

  return listed.stdout.trim();
}
