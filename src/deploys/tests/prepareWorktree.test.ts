import { assertEquals, assertRejects } from '@std/assert';
import { dirname, join } from '@std/path';
import { fail, failWithDetails, Rejection } from '@/core/operation.ts';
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
  const { git, calls } = fakeGit(root, answers);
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

  return { prepare, calls, requests, events, worktree };
}

Deno.test(
  'Deploys.PrepareWorktree makes the worktree of the commit and starts nothing for a program on PATH',
  () =>
    withProject({}, {}, async ({ root }) => {
      const made: string[][] = [];

      const { prepare, calls, requests, events, worktree } = preparing(root, ['deploy-it'], {
        answers: {
          detachedWorktree: (...args) => {
            made.push(args);

            return { success: true, data: undefined, errors: [] };
          },
        },
      });

      await prepare();

      assertEquals(made, [['/repository', worktree, commit]]);
      assertEquals(calls, ['detachedWorktree']);
      assertEquals(requests, []);
      assertEquals(events, [
        'Deploys.PrepareWorktree started',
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
    const mounted = preparing(root, ['scripts/deploy.sh'], { outcome: { exitCode: 126 } });
    const unusable = await assertRejects(() => mounted.prepare(), Rejection);

    assertEquals(unusable.errors, [{ id: 'deploy_temp_not_executable', folder: dirname(root) }]);
    assertEquals(mounted.calls, []);
    assertEquals(mounted.events, [
      'Deploys.PrepareWorktree started',
      'Deploys.PrepareWorktree rejected',
    ]);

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
          detachedWorktree: failWithDetails(
            'git_failed',
            { stderr: 'locked', exitCode: 128 },
            'git',
          ),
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
        answers: { detachedWorktree: fail('operation_cancelled') },
      });

      assertEquals((await assertRejects(() => stopped.prepare(), Rejection)).errors, [
        { id: 'operation_cancelled' },
      ]);
    }),
);
