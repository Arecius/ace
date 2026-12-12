import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { PrepareWorktree } from '@/deploys/operations/prepareWorktree.ts';
import { commit, fakeGit, fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

type Answers = Parameters<typeof fakeGit>[1];

function preparing(
  root: string,
  command: string[],
  {
    answers = {},
    outcome = {},
  }: { answers?: Answers; outcome?: Parameters<typeof fakeRunner>[0] } = {},
) {
  const { git, calls, requests: gitRequests } = fakeGit(root, answers);
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();
  const worktree = join(root, 'invocation-1');

  const prepare = (folder = root) =>
    runWithTrace(trace, () =>
      PrepareWorktree.execute({
        git,
        runner,
        signal: new AbortController().signal,
        repository: '/repository',
        commit,
        command,
        folder,
        worktree,
      }),
    );

  return { prepare, calls, gitRequests, requests, events, worktree };
}

Deno.test(
  'Deploys.PrepareWorktree makes the worktree of the commit and starts nothing for a program on PATH',
  () =>
    withProject({}, {}, async ({ root }) => {
      const { prepare, calls, gitRequests, requests, events, worktree } = preparing(root, [
        'deploy-it',
      ]);

      await prepare();

      assertEquals(gitRequests, [
        ['-C', '/repository', 'worktree', 'add', '--detach', worktree, commit],
      ]);

      assertEquals(calls, ['detachedWorktree']);
      assertEquals(requests, []);
      assertEquals(events, [
        'Deploys.PrepareWorktree started',
        'Git.AddDetachedWorktree started',
        'Git.AddDetachedWorktree completed',
        'Deploys.PrepareWorktree completed',
      ]);
    }),
);

Deno.test('Deploys.PrepareWorktree probes the folder for a script given by a relative path', () =>
  withProject({}, {}, async ({ root }) => {
    const { prepare, calls, requests } = preparing(root, ['scripts/deploy.sh']);

    await prepare();

    assertEquals(requests.length, 1);
    assertEquals(requests[0].executable, '/bin/sh');
    assertEquals(requests[0].argv, ['-c', 'exec "$0" "$@"', join(root, 'probe')]);
    assertEquals([requests[0].cwd, requests[0].timeoutMs], [root, 10000]);
    assertEquals(calls, ['detachedWorktree']);

    // The probe is removed whatever it found.
    assertEquals((await Array.fromAsync(Deno.readDir(root))).length, 0);
  }),
);

Deno.test('Deploys.PrepareWorktree rejects a folder that runs nothing, or cannot be written', () =>
  withProject({}, {}, async ({ root }) => {
    const mounted = preparing(root, ['scripts/deploy.sh'], {
      outcome: { exitCode: 126, stderr: 'sh: 1: exec: ./probe: Permission denied\n' },
    });

    const unusable = await assertRejects(() => mounted.prepare(), Rejection);

    assertEquals(unusable.errors, [
      { id: 'deploy_temp_not_executable', folder: dirname(root), reason: 'exited' },
    ]);

    // What the shell said is kept, so a refusal that is not the mount's can be told apart.
    assertEquals(unusable.details, {
      stderr: 'sh: 1: exec: ./probe: Permission denied\n',
      exitCode: 126,
      truncated: false,
      tool: 'sh',
    });

    assertEquals(mounted.calls, []);
    assertEquals(mounted.events, [
      'Deploys.PrepareWorktree started',
      'Deploys.PrepareWorktree rejected',
    ]);

    const slow = preparing(root, ['scripts/deploy.sh'], {
      outcome: { exitCode: null, signal: 'SIGTERM', timedOut: true },
    });

    const late = await assertRejects(() => slow.prepare(), Rejection);

    assertEquals(late.errors, [
      { id: 'deploy_temp_not_executable', folder: dirname(root), reason: 'timed_out' },
    ]);

    assertEquals(late.details, { stderr: '', exitCode: null, truncated: false, tool: 'sh' });

    const killed = preparing(root, ['scripts/deploy.sh'], {
      outcome: { exitCode: null, signal: 'SIGKILL', stderr: 'x'.repeat(2001) },
    });

    const ended = await assertRejects(() => killed.prepare(), Rejection);

    assertEquals(ended.errors, [
      { id: 'deploy_temp_not_executable', folder: dirname(root), reason: 'signalled' },
    ]);

    assertEquals(ended.details, {
      stderr: 'x'.repeat(2000),
      exitCode: null,
      truncated: true,
      tool: 'sh',
    });

    const cancelled = preparing(root, ['scripts/deploy.sh'], { outcome: { cancelled: true } });

    assertEquals((await assertRejects(() => cancelled.prepare(), Rejection)).errors, [
      { id: 'operation_cancelled' },
    ]);

    const unwritable = preparing(root, ['scripts/deploy.sh']);
    const missing = await assertRejects(() => unwritable.prepare(join(root, 'absent')), Rejection);

    assertEquals(missing.errors, [{ id: 'deploy_temp_unavailable' }]);
    assertEquals(unwritable.requests, []);
  }),
);

Deno.test(
  'Deploys.PrepareWorktree rejects when Git cannot make the worktree, and passes the rest on',
  () =>
    withProject({}, {}, async ({ root }) => {
      const unmade = preparing(root, ['deploy-it'], {
        answers: {
          git: [{ argv: ['worktree', 'add'], outcome: { exitCode: 128, stderr: 'locked' } }],
        },
      });

      const rejection = await assertRejects(() => unmade.prepare(), Rejection);

      assertEquals(rejection.errors, [{ id: 'deploy_worktree_failed' }]);

      assertEquals(rejection.details, {
        stderr: 'locked',
        exitCode: 128,
        truncated: false,
        tool: 'git',
      });

      const stopped = preparing(root, ['deploy-it'], {
        answers: {
          git: [{ argv: ['worktree', 'add'], outcome: { cancelled: true, exitCode: null } }],
        },
      });

      assertEquals((await assertRejects(() => stopped.prepare(), Rejection)).errors, [
        { id: 'operation_cancelled' },
      ]);
    }),
);
