import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { RepairWorktree } from '@/git/operations/repairWorktree.ts';
import { fakeGit, refused, tracing } from '@/git/tests/fakes.ts';

Deno.test('Git.RepairWorktree has Git rewrite the links of one worktree', async () => {
  const { git, requests, cwds } = fakeGit({});
  const { trace, events } = tracing();

  await runWithTrace(trace, () =>
    RepairWorktree.execute({ git, repository: '/work/shop', path: '/work/ws/feature' }),
  );

  assertEquals(requests, [
    ['--version'],
    ['-C', '/work/shop', 'worktree', 'repair', '/work/ws/feature'],
  ]);

  assertEquals(cwds, ['/work/shop', '/work/shop']);
  assertEquals(events, ['Git.RepairWorktree started', 'Git.RepairWorktree completed']);
});

Deno.test('Git.RepairWorktree rejects a refusal of Git as git_failed', async () => {
  const { git } = fakeGit(refused);

  const rejection = await assertRejects(
    () => RepairWorktree.execute({ git, repository: '/work/shop', path: '/work/ws/feature' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'git_failed' }]);
  assertEquals(rejection.details?.stderr, 'fatal: not a git repository');
});
