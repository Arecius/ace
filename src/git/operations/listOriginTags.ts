import { operation } from '@/core/operation.ts';
import { execute, type Git, slowGitTimeoutMs, withoutPrompts } from '@/git/lib/client.ts';

export type ListOriginTagsInput = {
  git: Git;
  path: string;
  // Optional tag pattern (such as `release/*`), asked from origin under `refs/tags/`.
  pattern?: string;
  timeoutMs?: number;
  // Run in its own process group with terminal prompts off, so SSH has no terminal to prompt on.
  noPrompts?: boolean;
};

/**
 * Git.ListOriginTags: each tag `origin` holds, with the commit it points at.
 *
 * @returns A map from plain tag name to commit sha.
 * @error `git_failed`: Git could not list origin's tags; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const ListOriginTags = operation({
  name: 'Git.ListOriginTags',
  context: ({ path, pattern }: ListOriginTagsInput) => ({ path, ...(pattern ? { pattern } : {}) }),
  process,
});

async function process({
  git,
  path,
  pattern,
  timeoutMs = slowGitTimeoutMs,
  noPrompts = false,
}: ListOriginTagsInput): Promise<Map<string, string>> {
  const argv = [
    '-C',
    path,
    'ls-remote',
    '--tags',
    'origin',
    ...(pattern ? [`refs/tags/${pattern}`] : []),
  ];

  const listed = await execute(
    git,
    path,
    argv,
    timeoutMs,
    noPrompts,
    noPrompts ? withoutPrompts() : undefined,
  );

  return parseRemoteTags(listed);
}

// Each tag with the commit it holds. An annotated tag is listed twice, the peeled `^{}` line right
// after its own, so the commit is what stays.
function parseRemoteTags(listing: string): Map<string, string> {
  const lines = listing.split('\n').filter(Boolean);

  return new Map(lines.map(parseRemoteTag));
}

function parseRemoteTag(line: string): [string, string] {
  const [commit, name] = line.split('\t');

  return [name.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, ''), commit];
}
