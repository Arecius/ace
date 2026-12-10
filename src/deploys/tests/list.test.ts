import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { List } from '@/deploys/operations/list.ts';
import { fakeGit, withProject } from '@/deploys/tests/fakes.ts';
import { type DeployResult, pushTagCommand } from '@/deploys/lib/tags.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'] },
  staging: { argv: ['deploy-it'], tags: 'local' },
  scratch: { argv: ['deploy-it'], tags: 'off' },
};

const older = 'deploy/production/20261030T120000Z-failed';
const newer = 'deploy/production/20261031T050817Z-succeeded';
const staged = 'deploy/staging/20261101T000000Z-succeeded';
const unpushed = 'deploy/production/20261102T000000Z-timed_out';

type Answers = Parameters<typeof fakeGit>[1];

function listing(context: ReturnType<typeof contextOf>, root: string, answers: Answers = {}) {
  const { git, calls } = fakeGit(root, answers);
  const { trace, events } = tracing();

  return {
    list: (environment?: string) =>
      runWithTrace(trace, () => List.execute({ git, context, environment })),
    calls,
    events,
  };
}

const entry = (tag: string, startedAt: string, result: DeployResult, commit: string) => ({
  environment: tag.split('/')[1],
  startedAt,
  result,
  commit,
  version: 'v1',
  tag,
});

const production = {
  older: entry(older, '2026-10-30T12:00:00Z', 'failed', 'c1'),
  newer: entry(newer, '2026-10-31T05:08:17Z', 'succeeded', 'c2'),
  unpushed: entry(unpushed, '2026-11-02T00:00:00Z', 'timed_out', 'c7'),
};

const staging = entry(staged, '2026-11-01T00:00:00Z', 'succeeded', 'c5');

Deno.test(
  'Deploys.List gives the deploys newest first: origin’s, this checkout’s, the pending',
  () =>
    withProject(deploy, {}, async ({ root, context }) => {
      const answers: Answers = {
        git: [
          {
            argv: ['ls-remote', '--tags', 'origin', 'refs/tags/deploy/*'],
            outcome: {
              stdout: [
                `c1\trefs/tags/${older}`,
                `c2\trefs/tags/${newer}`,
                'c3\trefs/tags/deploy/production/by-hand',
                'c4\trefs/tags/deploy/staging/20261029T000000Z-succeeded',
              ].join('\n'),
            },
          },
          {
            argv: ['for-each-ref', 'refs/tags/deploy/'],
            outcome: {
              stdout: [`${staged} c5 `, 'deploy/production/20261028T000000Z-succeeded c6 '].join(
                '\n',
              ),
            },
          },
          {
            argv: ['for-each-ref', 'refs/ace/pending/deploy/'],
            outcome: {
              stdout: [`refs/ace/pending/${unpushed} c7`, `refs/ace/pending/${newer} c2`].join(
                '\n',
              ),
            },
          },
        ],
      };

      const all = listing(context, root, answers);

      assertEquals(await all.list(), {
        deploys: [staging, production.newer, production.older],
        skipped: 1,
        pending: [{ ...production.unpushed, push: pushTagCommand(root, 'c7', unpushed) }],
      });

      assertEquals(all.calls.filter((call) => call === 'dropPendingTag').length, 1);
      assertEquals(all.events, [
        'Deploys.List started',
        'Git.FetchCheckoutRoot started',
        'Git.FetchCheckoutRoot completed',
        'Git.FetchOriginUrl started',
        'Git.FetchOriginUrl completed',
        'Git.ListOriginTags started',
        'Git.ListOriginTags completed',
        'Git.ListRefs started',
        'Git.ListRefs completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Git.DeleteRef started',
        'Git.DeleteRef completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Git.FetchCheckoutRoot started',
        'Git.FetchCheckoutRoot completed',
        'Git.FetchOriginUrl started',
        'Git.FetchOriginUrl completed',
        'Git.ListLocalTags started',
        'Git.ListLocalTags completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Git.FetchDescription started',
        'Git.FetchDescription completed',
        'Deploys.List completed',
      ]);

      const one = await listing(context, root, answers).list('staging');

      assertEquals(one, { deploys: [staging], skipped: 0, pending: [] });

      const none = listing(context, root, answers);

      assertEquals(await none.list('scratch'), { deploys: [], skipped: 0, pending: [] });
      assertEquals(none.calls, []);
    }),
);

Deno.test('Deploys.List rejects an unknown environment and a folder that is no checkout', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const unknown = listing(context, root);
    const rejection = await assertRejects(() => unknown.list('ghost'), Rejection);

    assertEquals(rejection.errors, [{ id: 'deploy_environment_unknown' }]);
    assertEquals(unknown.calls, []);
    assertEquals(unknown.events, ['Deploys.List started', 'Deploys.List rejected']);

    const missing = await assertRejects(
      () =>
        listing(context, root, {
          git: [
            {
              argv: ['rev-parse', '--show-toplevel'],
              outcome: { exitCode: 128, stderr: 'fatal: not a git repository' },
            },
          ],
        }).list(),
      Rejection,
    );

    assertEquals(missing.errors, [{ id: 'deploy_repository_missing' }]);

    const cancelled = await assertRejects(
      () =>
        listing(context, root, {
          git: [
            {
              argv: ['ls-remote', '--tags', 'origin', 'refs/tags/deploy/*'],
              outcome: { cancelled: true, exitCode: null },
            },
          ],
        }).list(),
      Rejection,
    );

    assertEquals(cancelled.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(cancelled.fields, {});
  }),
);

Deno.test('Deploys.List rejects when origin cannot say, and still gives what is pending', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const pendingReply = {
      argv: ['for-each-ref', 'refs/ace/pending/deploy/'],
      outcome: {
        stdout: [
          `refs/ace/pending/${unpushed} c7`,
          `refs/ace/pending/${newer} c2`,
          'refs/ace/pending/deploy/staging/20261029T000000Z-succeeded c4',
        ].join('\n'),
      },
    };

    const refused = await assertRejects(
      () =>
        listing(context, root, {
          git: [
            pendingReply,
            {
              argv: ['ls-remote', '--tags', 'origin', 'refs/tags/deploy/*'],
              outcome: { exitCode: 128, stderr: 'no route' },
            },
          ],
        }).list(),
      Rejection,
    );

    assertEquals(refused.errors, [{ id: 'deploy_history_unreachable' }]);

    assertEquals(refused.details, {
      stderr: 'no route',
      exitCode: 128,
      truncated: false,
      tool: 'git',
    });

    assertEquals(refused.fields, {
      pendingDeploys: [
        { ...production.unpushed, push: pushTagCommand(root, 'c7', unpushed) },
        { ...production.newer, push: pushTagCommand(root, 'c2', newer) },
      ],
    });

    const late = await assertRejects(
      () =>
        listing(context, root, {
          git: [
            {
              argv: ['ls-remote', '--tags', 'origin', 'refs/tags/deploy/*'],
              outcome: { timedOut: true, exitCode: null },
            },
          ],
        }).list(),
      Rejection,
    );

    assertEquals(late.errors, [{ id: 'deploy_history_unreachable' }]);
    assertEquals(late.fields, { pendingDeploys: [] });

    assertEquals(late.details, {
      stderr: 'Origin did not answer within the deadline.',
      exitCode: null,
      truncated: false,
    });
  }),
);
