import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type ListLocalTagsInput = { git: Git; path: string; prefix?: string };

/**
 * Git.ListLocalTags: this checkout's own tags under `prefix` (or all of them), with the commit
 * each names. Annotated tags are peeled to their commit.
 *
 * @returns A map from plain tag name to commit sha.
 * @error `git_failed`: Git could not list the tags; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListLocalTags = operation({
  name: 'Git.ListLocalTags',
  context: ({ path, prefix }: ListLocalTagsInput) => ({ path, ...(prefix ? { prefix } : {}) }),
  process,
});

async function process({
  git,
  path,
  prefix = '',
}: ListLocalTagsInput): Promise<Map<string, string>> {
  const listed = await execute(git, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname:strip=2) %(objectname) %(*objectname)',
    `refs/tags/${prefix}`,
  ]);

  const tags = new Map<string, string>();

  for (const line of listed.split('\n').filter(Boolean)) {
    const [tag, object, peeled] = line.split(' ');

    tags.set(tag, peeled || object);
  }

  return tags;
}
