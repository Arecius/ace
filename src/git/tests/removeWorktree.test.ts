import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { RemoveWorktree } from '@/git/operations/removeWorktree.ts';
import { fakeGit, tracing } from '@/git/tests/fakes.ts';

// Neither folder exists, and nothing is mounted under them.
const repository = '/nonexistent/shop';
const path = '/nonexistent/workspaces/feature';

Deno.test('Git.RemoveWorktree passes force once, and twice for a locked worktree', async () => {
  const { git, requests, cwds } = fakeGit({}, {});
  const { trace, events } = tracing();

  await runWithTrace(trace, async () => {
    await RemoveWorktree.execute({ git, repository, path });
    await RemoveWorktree.execute({ git, repository, path, force: true, locked: true });
  });

  assertEquals(requests, [
    ['--version'],
    ['-C', repository, 'worktree', 'remove', path],
    ['-C', repository, 'worktree', 'remove', '--force', '--force', path],
  ]);

  assertEquals(cwds, [repository, repository, repository]);

  assertEquals(events, [
    'Git.RemoveWorktree started',
    'Git.RemoveWorktree completed',
    'Git.RemoveWorktree started',
    'Git.RemoveWorktree completed',
  ]);
});

Deno.test('Git.RemoveWorktree rejects a relative path before asking Git', async () => {
  for (const [from, to] of [
    ['shop', path],
    [repository, 'workspaces/feature'],
  ]) {
    const { git, requests } = fakeGit();

    const rejection = await assertRejects(
      () => RemoveWorktree.execute({ git, repository: from, path: to }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'repository_path_invalid' }]);
    assertEquals(requests, []);
  }
});

Deno.test('Git.RemoveWorktree rejects a folder whose mounts cannot be read', async () => {
  const original = Deno.Command;

  // The host's mount table is unreadable, so the whole folder counts as mounted.
  Deno.Command = class extends original {
    private mountTable: boolean;

    constructor(command: string | URL, options?: Deno.CommandOptions) {
      super(command, options);
      this.mountTable =
        options?.args?.some(
          (arg) => arg === 'exec cat /proc/self/mountinfo' || arg === 'exec /sbin/mount',
        ) ?? false;
    }

    override output(): Promise<Deno.CommandOutput> {
      if (!this.mountTable) {
        return super.output();
      }

      return Promise.resolve({
        code: 1,
        success: false,
        signal: null,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
      });
    }
  };

  try {
    const { git, requests } = fakeGit();

    const rejection = await assertRejects(
      () => RemoveWorktree.execute({ git, repository, path }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'permission_denied' }]);
    assertEquals(rejection.details, { stderr: path, exitCode: null, truncated: false });
    assertEquals(requests, []);
  } finally {
    Deno.Command = original;
  }
});

Deno.test('Git.RemoveWorktree keeps a refusal of Git, unless the worktree is gone', async () => {
  const refusal = { exitCode: 128, stderr: 'fatal: cannot remove a locked working tree' };
  const listing = ['-C', repository, 'worktree', 'list', '--porcelain', '-z'];

  // The folder is absent and Git no longer lists it: already removed.
  const gone = fakeGit(refusal, { stdout: `worktree ${repository}\0HEAD abc\0\0` });

  await RemoveWorktree.execute({ git: gone.git, repository, path, force: true });

  assertEquals(gone.requests, [
    ['--version'],
    ['-C', repository, 'worktree', 'remove', '--force', path],
    listing,
  ]);

  // Still listed, or the list could not be read: the refusal stands.
  for (const answer of [
    { stdout: `worktree ${repository}\0\0worktree ${path}\0\0` },
    { exitCode: 128, stderr: 'fatal: not a git repository' },
  ]) {
    const { git, requests } = fakeGit(refusal, answer);

    const rejection = await assertRejects(
      () => RemoveWorktree.execute({ git, repository, path, force: true }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
    assertEquals(rejection.details?.stderr, 'fatal: cannot remove a locked working tree');
    assertEquals(requests.at(-1), listing);
  }
});
