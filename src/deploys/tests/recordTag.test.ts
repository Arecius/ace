import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { runWithTrace } from '@/core/trace.ts';
import { RecordTag } from '@/deploys/operations/recordTag.ts';
import { commit, fakeGit } from '@/deploys/tests/fakes.ts';
import { pushTagCommand } from '@/deploys/lib/tags.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const tag = 'deploy/pushed/20261031T050817Z-succeeded';

type Answers = Parameters<typeof fakeGit>[1];

function recording(mode: 'push' | 'local', answers: Answers = {}) {
  const { git, calls } = fakeGit('/repository', answers);
  const { trace, events } = tracing();
  const notices: Notice[] = [];

  const record = () =>
    runWithTrace(trace, () =>
      RecordTag.execute({
        tagGit: git,
        cleanupGit: git,
        notice: (notice) => {
          notices.push(notice);
        },
        mode,
        repository: '/repository',
        commit,
        tag,
      }),
    );

  return { record, calls, notices, events, report: trace.report };
}

Deno.test('Deploys.RecordTag pushes the tag and says so, without making a local one', async () => {
  const pushing = recording('push');

  await pushing.record();

  assertEquals(pushing.calls, ['pushTag']);
  assertEquals(pushing.notices, [{ id: 'deploy_tag_pushing', tag }]);
  assertEquals(pushing.report.tagPushes, [{ tag, commit, pushed: true }]);
});

Deno.test('Deploys.RecordTag keeps the tag in the checkout with local, and says so', async () => {
  const keeping = recording('local');

  await keeping.record();

  assertEquals(keeping.calls, ['createLocalTag']);
  assertEquals(keeping.notices, [{ id: 'deploy_tag_kept', tag }]);
  assertEquals(keeping.report.localTags, [{ tag, commit }]);
});

Deno.test('Deploys.RecordTag rejects a push Git refused, and keeps the deploy listed', async () => {
  const pushRefusal = {
    argv: ['push'],
    outcome: { exitCode: 128, stderr: 'remote hung up' },
  };

  const refused = recording('push', { git: [pushRefusal] });
  const rejection = await assertRejects(() => refused.record(), Rejection);

  assertEquals(rejection.errors, [{ id: 'deploy_tag_push_failed' }]);

  assertEquals(rejection.fields, {
    tagPush: {
      tag,
      command: pushTagCommand('/repository', commit, tag),
      stderr: 'remote hung up',
      recorded: true,
    },
  });

  assertEquals(refused.report.tagPushes, [{ tag, commit, pushed: false }]);
  assertEquals(refused.calls, ['pushTag', 'recordPendingTag']);
  assertEquals(refused.events, [
    'Deploys.RecordTag started',
    'Ace change',
    'Git.PushTag started',
    'Git.PushTag rejected',
    'Git.UpdateRef started',
    'Git.UpdateRef completed',
    'Deploys.RecordTag rejected',
  ]);

  const unrecorded = recording('push', {
    git: [pushRefusal, { argv: ['update-ref'], outcome: { exitCode: 128, stderr: 'locked' } }],
  });

  const both = await assertRejects(() => unrecorded.record(), Rejection);

  assertEquals((both.fields.tagPush as Record<string, unknown>).recorded, false);
});

Deno.test('Deploys.RecordTag says why a push Git never finished', async () => {
  const cases = [
    {
      outcome: { cancelled: true, exitCode: null },
      reason: 'The push was abandoned at the second cancel.',
    },
    {
      outcome: { timedOut: true, exitCode: null },
      reason: 'The push hit its deadline of 120 seconds.',
    },
  ];

  for (const { outcome, reason } of cases) {
    const stopped = recording('push', { git: [{ argv: ['push'], outcome }] });
    const rejection = await assertRejects(() => stopped.record(), Rejection);

    assertEquals((rejection.fields.tagPush as Record<string, unknown>).reason, reason);
    assertEquals((rejection.fields.tagPush as Record<string, unknown>).stderr, '');
  }
});

Deno.test('Deploys.RecordTag rejects a local tag Git refused, and passes a defect on', async () => {
  const refused = recording('local', {
    git: [{ argv: ['tag'], outcome: { exitCode: 128, stderr: 'tag exists' } }],
  });

  const rejection = await assertRejects(() => refused.record(), Rejection);

  assertEquals(rejection.errors, [{ id: 'deploy_tag_failed' }]);
  assertEquals(rejection.fields, { tagLocal: { tag, stderr: 'tag exists' } });

  const broken = recording('push', {
    git: [
      {
        argv: ['push'],
        outcome: () => {
          throw new TypeError('a defect');
        },
      },
    ],
  });

  assertEquals((await assertRejects(() => broken.record(), TypeError)).message, 'a defect');
  assertEquals(broken.events, [
    'Deploys.RecordTag started',
    'Ace change',
    'Git.PushTag started',
    'Git.PushTag failed',
    'Deploys.RecordTag failed',
  ]);
});
