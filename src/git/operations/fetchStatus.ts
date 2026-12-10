import { normalize } from '@std/path';
import { operation, rejectTool } from '@/core/operation.ts';
import { type Git, runGit } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

export type FetchStatusInput = {
  git: Git;
  path: string;
  // Untracked files, relative to the checkout, that do not count as changes.
  ignore?: string[];
};

/**
 * Git.FetchStatus: the uncommitted or untracked changes in a checkout, one `XY path` entry each
 * (Git's short status format), except untracked files whose path is exactly one of `ignore`. The
 * output is read raw and NUL-separated: a trimmed listing loses the leading space of ` M path`, and
 * `--porcelain` text quotes odd paths.
 *
 * @returns The entries, in Git's order.
 * @error `git_failed`: Git could not read the checkout; what it said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const FetchStatus = operation({
  name: 'Git.FetchStatus',
  context: ({ path }: FetchStatusInput) => ({ path }),
  process,
});

async function process({ git, path, ignore = [] }: FetchStatusInput): Promise<string[]> {
  const listed = await runGit(git, path, [
    '-C',
    path,
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
  ]);

  if (!processSucceeded(listed)) {
    rejectTool('git', 'git_failed', listed);
  }

  const ignored = ignore.map((file) => normalize(file));

  return statusEntries(listed.stdout).filter(
    (entry) => !(entry.startsWith('?? ') && ignored.includes(entry.slice(3))),
  );
}

function statusEntries(stdout: string): string[] {
  const tokens = stdout.split('\0').filter(Boolean);
  const entries: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];

    entries.push(entry);

    // A rename or copy is followed by the path it came from, which has no status of its own.
    if (/[RC]/.test(entry.slice(0, 2))) {
      index += 1;
    }
  }

  return entries;
}
