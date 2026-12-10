import { operation } from '@/core/operation.ts';
import { type Git, runGit } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

export type FetchRefFormatValidInput = { git: Git; path: string; ref: string };

/**
 * Git.FetchRefFormatValid: whether `ref` is a valid Git ref name (one-level names included).
 *
 * @returns True when Git accepts the format.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchRefFormatValid = operation({
  name: 'Git.FetchRefFormatValid',
  context: ({ path, ref }: FetchRefFormatValidInput) => ({ path, ref }),
  process,
});

async function process({ git, path, ref }: FetchRefFormatValidInput): Promise<boolean> {
  const checked = await runGit(git, path, [
    '-C',
    path,
    'check-ref-format',
    '--allow-onelevel',
    ref,
  ]);

  return processSucceeded(checked);
}
