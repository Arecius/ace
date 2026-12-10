import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { slowGitTimeoutMs } from '@/git/lib/client.ts';
import { AddDetachedWorktree } from '@/git/operations/addDetachedWorktree.ts';
import { DeleteRef } from '@/git/operations/deleteRef.ts';
import { FetchBranchOnOrigin } from '@/git/operations/fetchBranchOnOrigin.ts';
import { FetchCommitOnOrigin } from '@/git/operations/fetchCommitOnOrigin.ts';
import { FetchCommitReachable } from '@/git/operations/fetchCommitReachable.ts';
import { FetchDescription } from '@/git/operations/fetchDescription.ts';
import { FetchRefExists } from '@/git/operations/fetchRefExists.ts';
import { FetchRefFormatValid } from '@/git/operations/fetchRefFormatValid.ts';
import { ListLocalTagsHolding } from '@/git/operations/listLocalTagsHolding.ts';
import { ListRefs } from '@/git/operations/listRefs.ts';
import { UpdateRef } from '@/git/operations/updateRef.ts';
import { fakeGit, refused } from '@/git/tests/fakes.ts';

const version = ['--version'];

Deno.test('Git.UpdateRef updates a ref to a commit, or rejects with git_failed', async () => {
  const { git, requests } = fakeGit({});

  await UpdateRef.execute({ git, path: '/repo', ref: 'refs/custom/one', commit: 'abc123' });
  assertEquals(requests, [version, ['-C', '/repo', 'update-ref', 'refs/custom/one', 'abc123']]);

  const rejection = await assertRejects(
    () =>
      UpdateRef.execute({
        git: fakeGit(refused).git,
        path: '/repo',
        ref: 'refs/custom/one',
        commit: 'abc123',
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.ListRefs maps each ref under a prefix to its object sha', async () => {
  const { git, requests } = fakeGit({
    stdout: 'refs/custom/a aaa111\nrefs/custom/b bbb222\n',
  });

  assertEquals(
    await ListRefs.execute({ git, path: '/repo', prefix: 'refs/custom/' }),
    new Map([
      ['refs/custom/a', 'aaa111'],
      ['refs/custom/b', 'bbb222'],
    ]),
  );

  assertEquals(requests, [
    version,
    ['-C', '/repo', 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/custom/'],
  ]);

  assertEquals(
    await ListRefs.execute({ git: fakeGit({}).git, path: '/repo', prefix: 'refs/custom/' }),
    new Map(),
  );

  const rejection = await assertRejects(
    () => ListRefs.execute({ git: fakeGit(refused).git, path: '/repo', prefix: 'refs/custom/' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.DeleteRef deletes a ref, or rejects with git_failed', async () => {
  const { git, requests } = fakeGit({});

  await DeleteRef.execute({ git, path: '/repo', ref: 'refs/custom/one' });
  assertEquals(requests, [version, ['-C', '/repo', 'update-ref', '-d', 'refs/custom/one']]);

  const rejection = await assertRejects(
    () => DeleteRef.execute({ git: fakeGit(refused).git, path: '/repo', ref: 'refs/custom/one' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.FetchRefFormatValid checks whether Git accepts a ref name', async () => {
  const valid = fakeGit({});

  assertEquals(
    await FetchRefFormatValid.execute({ git: valid.git, path: '/repo', ref: 'main' }),
    true,
  );

  assertEquals(valid.requests, [
    version,
    ['-C', '/repo', 'check-ref-format', '--allow-onelevel', 'main'],
  ]);

  const invalid = fakeGit({ exitCode: 1 });

  assertEquals(
    await FetchRefFormatValid.execute({ git: invalid.git, path: '/repo', ref: 'HEAD~1' }),
    false,
  );

  const cancelled = await assertRejects(
    () =>
      FetchRefFormatValid.execute({
        git: fakeGit({ cancelled: true }).git,
        path: '/repo',
        ref: 'main',
      }),
    Rejection,
  );

  assertEquals(cancelled.errors, [{ id: 'operation_cancelled' }]);
});

Deno.test(
  'Git.FetchRefExists returns true when present, false on exit 1, git_failed otherwise',
  async () => {
    const found = fakeGit({ stdout: '' });

    assertEquals(
      await FetchRefExists.execute({ git: found.git, path: '/repo', ref: 'refs/heads/main' }),
      true,
    );

    assertEquals(found.requests, [
      version,
      ['-C', '/repo', 'show-ref', '--verify', '--quiet', 'refs/heads/main'],
    ]);

    const absent = fakeGit({ exitCode: 1 });

    assertEquals(
      await FetchRefExists.execute({ git: absent.git, path: '/repo', ref: 'refs/heads/ghost' }),
      false,
    );

    const rejection = await assertRejects(
      () =>
        FetchRefExists.execute({
          git: fakeGit(refused).git,
          path: '/repo',
          ref: 'refs/heads/main',
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test('Git.FetchBranchOnOrigin matches only the exact non-symbolic origin branch', async () => {
  const exact = fakeGit({ stdout: 'refs/remotes/origin/main \n' });

  assertEquals(
    await FetchBranchOnOrigin.execute({ git: exact.git, path: '/repo', branch: 'main' }),
    true,
  );

  assertEquals(exact.requests, [
    version,
    ['-C', '/repo', 'for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes/origin/main'],
  ]);

  const symbolic = fakeGit({ stdout: 'refs/remotes/origin/HEAD refs/remotes/origin/main\n' });

  assertEquals(
    await FetchBranchOnOrigin.execute({ git: symbolic.git, path: '/repo', branch: 'HEAD' }),
    false,
  );

  const prefixOnly = fakeGit({ stdout: 'refs/remotes/origin/main/extra \n' });

  assertEquals(
    await FetchBranchOnOrigin.execute({ git: prefixOnly.git, path: '/repo', branch: 'main' }),
    false,
  );

  const rejection = await assertRejects(
    () => FetchBranchOnOrigin.execute({ git: fakeGit(refused).git, path: '/repo', branch: 'main' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test(
  'Git.FetchCommitOnOrigin reports whether any origin branch holds the commit',
  async () => {
    const found = fakeGit({ stdout: 'abc123 commit\trefs/remotes/origin/main\n' });

    assertEquals(
      await FetchCommitOnOrigin.execute({ git: found.git, path: '/repo', commit: 'abc123' }),
      true,
    );

    assertEquals(found.requests, [
      version,
      ['-C', '/repo', 'for-each-ref', '--count=1', '--contains=abc123', 'refs/remotes/origin/'],
    ]);

    assertEquals(
      await FetchCommitOnOrigin.execute({ git: fakeGit({}).git, path: '/repo', commit: 'abc123' }),
      false,
    );

    const rejection = await assertRejects(
      () =>
        FetchCommitOnOrigin.execute({ git: fakeGit(refused).git, path: '/repo', commit: 'abc123' }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test(
  'Git.ListLocalTagsHolding returns the plain names of local tags holding the commit',
  async () => {
    const { git, requests } = fakeGit({ stdout: 'v1.0\nv2.0\n' });

    assertEquals(await ListLocalTagsHolding.execute({ git, path: '/repo', commit: 'abc123' }), [
      'v1.0',
      'v2.0',
    ]);

    assertEquals(requests, [
      version,
      [
        '-C',
        '/repo',
        'for-each-ref',
        '--format=%(refname:strip=2)',
        '--contains=abc123',
        'refs/tags/',
      ],
    ]);

    assertEquals(
      await ListLocalTagsHolding.execute({ git: fakeGit({}).git, path: '/repo', commit: 'abc123' }),
      [],
    );

    const rejection = await assertRejects(
      () =>
        ListLocalTagsHolding.execute({
          git: fakeGit(refused).git,
          path: '/repo',
          commit: 'abc123',
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test(
  'Git.FetchCommitReachable checks reachability and deduplicates candidate commits',
  async () => {
    const reached = fakeGit({ stdout: '0\n' });

    assertEquals(
      await FetchCommitReachable.execute({
        git: reached.git,
        path: '/repo',
        commit: 'abc123',
        commits: ['aaa111', 'bbb222', 'aaa111'],
      }),
      true,
    );

    assertEquals(reached.requests, [
      version,
      [
        '-C',
        '/repo',
        'rev-list',
        '--count',
        '--ignore-missing',
        'abc123',
        '--not',
        'aaa111',
        'bbb222',
      ],
    ]);

    const unreached = fakeGit({ stdout: '1\n' });

    assertEquals(
      await FetchCommitReachable.execute({
        git: unreached.git,
        path: '/repo',
        commit: 'abc123',
        commits: ['aaa111'],
      }),
      false,
    );

    const rejection = await assertRejects(
      () =>
        FetchCommitReachable.execute({
          git: fakeGit(refused).git,
          path: '/repo',
          commit: 'abc123',
          commits: [],
        }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  },
);

Deno.test('Git.FetchDescription describes a commit with optional tag exclusions', async () => {
  const excluded = fakeGit({ stdout: 'v1.2-3-gabc123\n' });

  assertEquals(
    await FetchDescription.execute({
      git: excluded.git,
      path: '/repo',
      commit: 'abc123',
      exclude: ['release/*', 'tmp/*'],
    }),
    'v1.2-3-gabc123',
  );

  assertEquals(excluded.requests, [
    version,
    [
      '-C',
      '/repo',
      'describe',
      '--tags',
      '--always',
      '--exclude',
      'release/*',
      '--exclude',
      'tmp/*',
      'abc123',
    ],
  ]);

  const plain = fakeGit({ stdout: 'abc123\n' });

  assertEquals(
    await FetchDescription.execute({ git: plain.git, path: '/repo', commit: 'abc123' }),
    'abc123',
  );

  assertEquals(plain.requests, [
    version,
    ['-C', '/repo', 'describe', '--tags', '--always', 'abc123'],
  ]);

  const rejection = await assertRejects(
    () => FetchDescription.execute({ git: fakeGit(refused).git, path: '/repo', commit: 'abc123' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});

Deno.test('Git.AddDetachedWorktree adds a detached worktree in its own group', async () => {
  const { git, requests, cwds, calls } = fakeGit({});

  await AddDetachedWorktree.execute({
    git,
    repository: '/repo',
    path: '/tmp/wt-1',
    commit: 'abc123',
  });

  assertEquals(requests, [
    version,
    ['-C', '/repo', 'worktree', 'add', '--detach', '/tmp/wt-1', 'abc123'],
  ]);

  assertEquals(cwds, ['/repo', '/repo']);
  assertEquals(calls[1].timeoutMs, slowGitTimeoutMs);
  assertEquals(calls[1].group, true);

  const rejection = await assertRejects(
    () =>
      AddDetachedWorktree.execute({
        git: fakeGit(refused).git,
        repository: '/repo',
        path: '/tmp/wt-1',
        commit: 'abc123',
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
});
