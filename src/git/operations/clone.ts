import { dirname } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { execute, type Git, refined } from '@/git/lib/client.ts';

export type CloneInput = { git: Git; remote: string; destination: string };

/**
 * Git.Clone: clones a remote repository into `destination`.
 *
 * @returns Nothing.
 * @error `source_missing`: the remote is empty or not a usable address, or Git could not clone
 *   it; what Git said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`, `permission_denied`: from
 *   running Git.
 */
export const Clone = operation({
  name: 'Git.Clone',
  context: ({ destination }: CloneInput) => ({ destination }),
  validate,
  process,
});

function validate({ remote }: CloneInput): void {
  if (!remote || remote.includes('\0')) {
    reject('source_missing');
  }
}

async function process({ git, remote, destination }: CloneInput): Promise<void> {
  await refined(
    'source_missing',
    execute.bind(null, git, dirname(destination), ['clone', '--', remote, destination]),
  );
}
