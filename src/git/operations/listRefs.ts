import { operation } from '@/core/operation.ts';
import { execute, type Git } from '@/git/lib/client.ts';

export type ListRefsInput = { git: Git; path: string; prefix: string };

/**
 * Git.ListRefs: every ref under `prefix` in the repository at `path`, with the object it points at.
 *
 * @returns A map from full ref name to object sha.
 * @error `git_failed`: Git could not list the refs; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListRefs = operation({
  name: 'Git.ListRefs',
  context: ({ path, prefix }: ListRefsInput) => ({ path, prefix }),
  process,
});

async function process({ git, path, prefix }: ListRefsInput): Promise<Map<string, string>> {
  const listed = await execute(git, path, [
    '-C',
    path,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    prefix,
  ]);

  const refs = new Map<string, string>();

  for (const line of listed.split('\n').filter(Boolean)) {
    const [ref, commit] = line.split(' ');

    refs.set(ref, commit);
  }

  return refs;
}
