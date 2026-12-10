import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { runWithTrace } from '@/core/trace.ts';
import { pushTagCommand } from '@/deploys/lib/tags.ts';
import { type Prepared, RunScript } from '@/deploys/operations/runScript.ts';
import { commit, fakeGit, fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'], tags: 'off' },
  pushed: { argv: ['deploy-it'] },
  kept: { argv: ['deploy-it'], tags: 'local' },
};

const started = new Date('2026-10-31T05:08:17Z');

type Answers = Parameters<typeof fakeGit>[1];

function running(
  context: ReturnType<typeof contextOf>,
  root: string,
  {
    answers = {},
    outcome = {},
    aborted = false,
  }: { answers?: Answers; outcome?: Partial<ProcessOutcome>; aborted?: boolean } = {},
) {
  const { git, calls } = fakeGit(root, answers);
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();
  const notices: Notice[] = [];
  const controller = new AbortController();

  if (aborted) {
    controller.abort();
  }

  const prepared: Prepared = {
    checks: [],
    changes: [],
    commit,
    version: 'v1',
    command: ['deploy-it', '--fast'],
    repository: root,
    folder: 'sub',
    timeoutSeconds: 30,
    environmentFiles: [],
    values: { TOKEN: 'secret' },
    refusal: null,
  };

  const run = (environment = 'production') =>
    runWithTrace(trace, () =>
      RunScript.execute({
        runner,
        signal: controller.signal,
        now: () => started,
        tagGit: git,
        cleanupGit: git,
        notice: (notice) => {
          notices.push(notice);
        },
        context,
        environment,
        ref: 'main',
        prepared,
        worktree: '/worktree',
      }),
    );

  return { run, calls, requests, events, notices, trace };
}

Deno.test(
  'Deploys.RunScript runs the script from its folder of the worktree and returns the outcome',
  () =>
    withProject(deploy, {}, async ({ root, context }) => {
      const { run, requests, calls, events } = running(context, root);

      assertEquals(await run(), {
        environment: 'production',
        ref: 'main',
        commit,
        version: 'v1',
        result: 'succeeded',
        exitCode: 0,
        tag: null,
      });

      const [{ executable, argv, cwd, env, stdin, timeoutMs }] = requests;

      assertEquals(
        [executable, argv, cwd, stdin, timeoutMs],
        [
          '/bin/sh',
          ['-c', 'exec "$0" "$@"', 'deploy-it', '--fast'],
          '/worktree/sub',
          'closed',
          30000,
        ],
      );

      assertEquals(
        [env?.ACE_DEPLOY_ENV, env?.ACE_DEPLOY_REF, env?.ACE_DEPLOY_COMMIT, env?.ACE_DEPLOY_VERSION],
        ['production', 'main', commit, 'v1'],
      );

      assertEquals([env?.ACE_PROJECT_ROOT, env?.TOKEN], [root, 'secret']);
      assertEquals(calls, []);
      assertEquals(events, ['Deploys.RunScript started', 'Deploys.RunScript completed']);
    }),
);

Deno.test('Deploys.RunScript records the tag the environment asks for, in the outcome', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const pushed = running(context, root);

    assertEquals((await pushed.run('pushed')).tag, 'deploy/pushed/20261031T050817Z-succeeded');
    assertEquals(pushed.calls, ['pushTag']);
    assertEquals(pushed.events.slice(1, 7), [
      'Deploys.RecordTag started',
      'Ace change',
      'Git.PushTag started',
      'Git.PushTag completed',
      'Ace change',
      'Deploys.RecordTag completed',
    ]);

    const kept = running(context, root);

    assertEquals((await kept.run('kept')).tag, 'deploy/kept/20261031T050817Z-succeeded');
    assertEquals(kept.calls, ['createLocalTag']);
  }),
);

Deno.test(
  'Deploys.RunScript rejects a failed script with the exit code, and what it did in the fields',
  () =>
    withProject(deploy, {}, async ({ root, context }) => {
      const failed = running(context, root, { outcome: { exitCode: 3 } });
      const rejection = await assertRejects(() => failed.run(), Rejection);

      assertEquals(rejection.errors, [{ id: 'deploy_failed' }]);
      assertEquals(rejection.details, { stderr: '', exitCode: 3, truncated: false });

      assertEquals(rejection.fields, {
        childExitCode: 3,
        deploy: {
          environment: 'production',
          ref: 'main',
          commit,
          version: 'v1',
          result: 'failed',
          exitCode: 3,
          tag: null,
        },
      });

      assertEquals(failed.events, ['Deploys.RunScript started', 'Deploys.RunScript rejected']);
    }),
);

Deno.test(
  'Deploys.RunScript rejects a cancelled script or one out of time, tagging it all the same',
  () =>
    withProject(deploy, {}, async ({ root, context }) => {
      const cancelled = running(context, root, { outcome: { exitCode: null, cancelled: true } });
      const stopped = await assertRejects(() => cancelled.run('kept'), Rejection);

      assertEquals(stopped.errors, [{ id: 'operation_cancelled' }]);
      assertEquals(stopped.details, undefined);
      assertEquals(cancelled.calls, ['createLocalTag']);

      const late = running(context, root, { outcome: { exitCode: null, timedOut: true } });
      const timedOut = await assertRejects(() => late.run('kept'), Rejection);

      assertEquals(timedOut.errors, [{ id: 'operation_timeout' }]);

      assertEquals(
        (timedOut.fields.deploy as { tag: string }).tag,
        'deploy/kept/20261031T050817Z-timed_out',
      );
    }),
);

Deno.test('Deploys.RunScript starts nothing when the deploy was cancelled before it', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const before = running(context, root, { aborted: true });
    const rejection = await assertRejects(() => before.run(), Rejection);

    assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(rejection.fields, {});
    assertEquals(before.requests, []);
  }),
);

Deno.test('Deploys.RunScript adds a tag that could not be recorded to the outcome', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const refusal = { exitCode: 128, stderr: 'remote hung up' };
    const tag = 'deploy/pushed/20261031T050817Z-succeeded';

    const unpushed = running(context, root, {
      answers: { git: [{ argv: ['push'], outcome: refusal }] },
    });

    const pushRefused = await assertRejects(() => unpushed.run('pushed'), Rejection);

    assertEquals(pushRefused.errors, [{ id: 'deploy_tag_push_failed' }]);

    assertEquals(pushRefused.fields.tagPush, {
      tag,
      command: pushTagCommand(root, commit, tag),
      stderr: 'remote hung up',
      recorded: true,
    });

    assertEquals(Object.keys(pushRefused.fields), ['childExitCode', 'deploy', 'tagPush']);
    assertEquals(unpushed.notices, [{ id: 'deploy_tag_pushing', tag }]);

    const abandoned = running(context, root, {
      answers: {
        git: [
          { argv: ['push'], outcome: { timedOut: true, exitCode: null } },
          { argv: ['update-ref'], outcome: { exitCode: 128, stderr: 'locked' } },
        ],
      },
      outcome: { exitCode: 3 },
    });

    const both = await assertRejects(() => abandoned.run('pushed'), Rejection);

    assertEquals(both.errors, [{ id: 'deploy_failed' }, { id: 'deploy_tag_push_failed' }]);
    assertEquals(both.details, { stderr: '', exitCode: 3, truncated: false });

    const unkept = running(context, root, {
      answers: { git: [{ argv: ['tag'], outcome: refusal }] },
    });

    const tagRefused = await assertRejects(() => unkept.run('kept'), Rejection);

    assertEquals(tagRefused.errors, [{ id: 'deploy_tag_failed' }]);

    assertEquals(tagRefused.fields.tagLocal, {
      tag: 'deploy/kept/20261031T050817Z-succeeded',
      stderr: 'remote hung up',
    });
  }),
);

Deno.test(
  'Deploys.RunScript reports what the script did when recording the tag hits a defect',
  () =>
    withProject(deploy, {}, async ({ root, context }) => {
      const broken = running(context, root, {
        answers: {
          git: [
            {
              argv: ['push'],
              outcome: () => {
                throw new TypeError('a defect');
              },
            },
          ],
        },
      });

      assertEquals(
        (await assertRejects(() => broken.run('pushed'), TypeError)).message,
        'a defect',
      );

      assertEquals(Object.keys(broken.trace.report), ['tagPushes', 'childExitCode', 'deploy']);
      assertEquals(broken.trace.report.childExitCode, 0);
    }),
);
