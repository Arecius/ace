import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { AddWorktree } from '@/git/operations/addWorktree.ts';
import { fakeGit, tracing } from '@/git/tests/fakes.ts';

// No such folder: Git is asked to forget worktrees whose folder is gone before it adds this one.
const workspacePath = '/nonexistent/workspaces/feature';
const absent = { exitCode: 1 };
const found = { stdout: 'abc123 refs/x\n' };

const add = (git: ReturnType<typeof fakeGit>['git'], branch = 'feature', baseRef = 'main') =>
  AddWorktree.execute({ git, primaryPath: '/work/shop', workspacePath, branch, baseRef });

Deno.test('Git.AddWorktree makes a new branch from the base ref', async () => {
  const { git, requests, cwds } = fakeGit(
    {},
    { stdout: '/work/shop\n' },
    absent,
    absent,
    { stdout: 'c0ffee\n' },
    {},
    {},
  );

  const { trace, events } = tracing();
  const added = await runWithTrace(trace, () => add(git));

  assertEquals(added, {
    primaryPath: '/work/shop',
    workspacePath,
    branch: 'feature',
    baseCommit: 'c0ffee',
    existing: null,
  });

  assertEquals(requests, [
    ['--version'],
    ['check-ref-format', '--branch', 'feature'],
    ['-C', '/work/shop', 'rev-parse', '--show-toplevel'],
    ['-C', '/work/shop', 'show-ref', '--verify', '--quiet', 'refs/heads/feature'],
    ['-C', '/work/shop', 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/feature'],
    ['-C', '/work/shop', 'rev-parse', '--verify', 'main^{commit}'],
    ['-C', '/work/shop', 'worktree', 'prune'],
    ['-C', '/work/shop', 'worktree', 'add', '-b', 'feature', workspacePath, 'c0ffee'],
  ]);

  assertEquals(new Set(cwds), new Set(['/work/shop']));
  assertEquals(events, ['Git.AddWorktree started', 'Git.AddWorktree completed']);
});

Deno.test('Git.AddWorktree checks out the local branch of that name', async () => {
  const { git, requests } = fakeGit(
    {},
    { stdout: '/work/shop\n' },
    found,
    absent,
    { stdout: 'c0ffee\n' },
    {},
    {},
  );

  const added = await add(git, 'feature', '');

  assertEquals(added.existing, 'branch');
  assertEquals(added.baseCommit, 'c0ffee');

  assertEquals(requests.slice(5), [
    ['-C', '/work/shop', 'rev-parse', '--verify', 'refs/heads/feature^{commit}'],
    ['-C', '/work/shop', 'worktree', 'prune'],
    ['-C', '/work/shop', 'worktree', 'add', workspacePath, 'feature'],
  ]);
});

Deno.test("Git.AddWorktree tracks origin's branch of that name", async () => {
  const { git, requests } = fakeGit(
    {},
    { stdout: '/work/shop\n' },
    absent,
    found,
    { stdout: 'c0ffee\n' },
    {},
    {},
  );

  const added = await add(git);

  assertEquals(added.existing, 'origin_branch');

  assertEquals(requests.slice(5), [
    ['-C', '/work/shop', 'rev-parse', '--verify', 'refs/remotes/origin/feature^{commit}'],
    ['-C', '/work/shop', 'worktree', 'prune'],
    [
      '-C',
      '/work/shop',
      'worktree',
      'add',
      '--track',
      '-b',
      'feature',
      workspacePath,
      'origin/feature',
    ],
  ]);
});

Deno.test("Git.AddWorktree starts from origin's default branch without a base ref", async () => {
  const { git, requests } = fakeGit(
    {},
    { stdout: '/work/shop\n' },
    absent,
    absent,
    { stdout: 'refs/remotes/origin/main\n' },
    { stdout: 'c0ffee\n' },
    {},
    {},
  );

  const added = await add(git, 'feature', '');

  assertEquals(added.existing, null);

  assertEquals(requests.slice(5, 7), [
    ['-C', '/work/shop', 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    ['-C', '/work/shop', 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'],
  ]);
});

Deno.test('Git.AddWorktree rejects an unusable branch or base ref before asking Git', async () => {
  const names = [
    ['', 'main'],
    ['-x', 'main'],
    ['fe\0ature', 'main'],
    ['feature', '-x'],
    ['feature', 'ma\0in'],
  ];

  for (const [branch, baseRef] of names) {
    const { git, requests } = fakeGit();
    const rejection = await assertRejects(() => add(git, branch, baseRef), Rejection);

    assertEquals(rejection.errors, [{ id: 'branch_invalid' }]);
    assertEquals(requests, []);
  }
});

Deno.test('Git.AddWorktree rejects each refusal by its identifier', async () => {
  const top = { stdout: '/work/shop\n' };

  const cases: [string, string, Parameters<typeof fakeGit>][] = [
    ['branch_invalid', 'main', [{ exitCode: 1, stderr: 'fatal: not a valid branch name' }]],
    ['source_missing', 'main', [{}, { stdout: '/work\n' }]],
    ['git_failed', 'main', [{}, top, { exitCode: 128 }]],
    ['base_ref_unresolved', '', [{}, top, absent, absent, absent]],
    ['base_ref_unresolved', 'main', [{}, top, absent, absent, { exitCode: 128 }]],
  ];

  for (const [error, baseRef, outcomes] of cases) {
    const { git, requests } = fakeGit(...outcomes);
    const rejection = await assertRejects(() => add(git, 'feature', baseRef), Rejection);

    assertEquals(rejection.errors, [{ id: error }]);
    assertEquals(requests.length, outcomes.length + 1);
  }
});

Deno.test("Git.AddWorktree names Git's refusal to add the worktree", async () => {
  const refusals = [
    ['workspace_path_exists', `fatal: '${workspacePath}' already exists`],
    ['branch_in_use', "fatal: 'feature' is already checked out at '/work/other'"],
    ['branch_in_use', "fatal: 'feature' is already used by worktree at '/work/other'"],
    ['git_failed', 'fatal: invalid reference: c0ffee'],
  ];

  for (const [error, stderr] of refusals) {
    const { git } = fakeGit(
      {},
      { stdout: '/work/shop\n' },
      absent,
      absent,
      { stdout: 'c0ffee\n' },
      {},
      { exitCode: 128, stderr },
    );

    const rejection = await assertRejects(() => add(git), Rejection);

    assertEquals(rejection.errors, [{ id: error }]);
    assertEquals(rejection.details?.stderr, stderr);
  }
});
