import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type CreateTagInput = { git: Git; path: string; tag: string; commit: string };

/**
 * Git.CreateTag: creates a lightweight local tag pointing at `commit`. Git refuses a name that
 * already exists, so nothing is moved.
 *
 * @returns Nothing.
 * @error `git_failed`: Git could not create the tag; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const CreateTag = operation({
  name: 'Git.CreateTag',
  context: ({ path, tag, commit }: CreateTagInput) => ({ path, tag, commit }),
  process,
});

async function process({ git, path, tag, commit }: CreateTagInput): Promise<void> {
  await execute(git, path, ['-C', path, 'tag', tag, commit]);
}
