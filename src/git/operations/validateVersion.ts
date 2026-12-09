import { operation } from '@/core/operation.ts';
import { type Git, requireSupportedGit } from '@/git/lib/client.ts';

export type ValidateVersionInput = { git: Git; path: string };

/**
 * Git.ValidateVersion: refuses a Git older than Ace works with, for an operation that changes
 * something before it first uses a repository. The version is read once for each runner; one that
 * cannot be read is let through.
 *
 * @returns Nothing.
 * @error `git_too_old`: the installed Git is older than the minimum; the fields `installed` and
 *   `minimum` say which.
 * @error `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ValidateVersion = operation({
  name: 'Git.ValidateVersion',
  context: ({ path }: ValidateVersionInput) => ({ path }),
  validate,
  process: () => {},
});

function validate({ git, path }: ValidateVersionInput): Promise<void> {
  return requireSupportedGit(git, path);
}
