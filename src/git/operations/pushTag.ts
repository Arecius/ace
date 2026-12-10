import { operation, rejectTool } from '@/core/operation.ts';
import { type Git, runGit, tagTimeoutMs, withoutPrompts } from '@/git/lib/client.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { rejectWithOutput } from '@/infrastructure/rejection.ts';

export type PushTagInput = {
  git: Git;
  path: string;
  commit: string;
  tag: string;
  timeoutMs?: number;
};

/**
 * Git.PushTag: pushes a commit as a tag to `origin` without creating a local tag or forcing it.
 *
 * @returns Nothing.
 * @error `git_failed`: Git refused the push, or `origin` already had `tag` at this commit; what
 *   Git said goes in the details.
 * @error `git_too_old`, `operation_cancelled`, `operation_timeout`: from running Git.
 */
export const PushTag = operation({
  name: 'Git.PushTag',
  context: ({ path, commit, tag }: PushTagInput) => ({ path, commit, tag }),
  process,
});

// The one thing Ace pushes. The refspec makes no local tag and nothing forces it. Git refuses a
// tag that exists at another commit, but calls one at this commit up to date and exits 0, which
// only the porcelain `=` line tells apart from a push; that form also puts the refusal on stdout.
// The two other options keep `push.followTags` and `push.recurseSubmodules` from adding to it.
// In its own group, so a Ctrl-C at the terminal stays with Ace, which decides.
async function process({
  git,
  path,
  commit,
  tag,
  timeoutMs = tagTimeoutMs,
}: PushTagInput): Promise<void> {
  const pushed = await runGit(
    git,
    path,
    [
      '-C',
      path,
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--recurse-submodules=no',
      'origin',
      `${commit}:refs/tags/${tag}`,
    ],
    timeoutMs,
    true,
    withoutPrompts(),
  );

  const lines = tagStatusLines(pushed.stdout, tag);

  if (!processSucceeded(pushed)) {
    const refusals = lines.filter((line) => line.startsWith('!\t'));
    const stderr = [...refusals, pushed.stderr].join('\n');

    rejectTool('git', 'git_failed', { ...pushed, stderr });
  }

  if (lines.some((line) => line.startsWith('=\t'))) {
    rejectWithOutput(
      'git_failed',
      {
        stderr: `origin already has ${tag} at this commit, so nothing was pushed.`,
        exitCode: 0,
      },
      'git',
    );
  }
}

// Git's own status lines for this tag in `push --porcelain`: `To <url>`, then flag, tab,
// `<from>:<to>`, tab, summary. A pre-push hook writes to the same stdout before Git does and can
// print anything, so only what follows the last `To` line counts.
function tagStatusLines(stdout: string, tag: string): string[] {
  const lines = stdout.split('\n');
  const start = lines.findLastIndex((line) => line.startsWith('To '));

  if (start === -1) {
    return [];
  }

  return lines.slice(start + 1).filter((line) => matchesTagStatus(line, tag));
}

function matchesTagStatus(line: string, tag: string): boolean {
  const fields = line.split('\t');

  return fields.length === 3 && fields[0].length === 1 && fields[1].endsWith(`:refs/tags/${tag}`);
}
