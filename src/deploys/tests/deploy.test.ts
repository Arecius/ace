import { assertEquals, assertRejects } from '@std/assert';
import { basename, dirname } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Deploy } from '@/deploys/operations/deploy.ts';
import { commit, fakeGit, fakeRunner, testRoot, withProject } from '@/deploys/tests/fakes.ts';
import { pushTagCommand } from '@/deploys/lib/tags.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

// The deploy makes its worktree folder in the temporary folder, which tests keep in their root.
Deno.env.set('TMPDIR', testRoot);

const deploy = {
  production: { argv: ['deploy-it'], tags: 'off' },
  pushed: { argv: ['deploy-it'] },
  kept: { argv: ['deploy-it'], tags: 'local' },
  scripted: { script: 'deploy.sh', tags: 'off' },
};

const started = new Date('2026-10-31T05:08:17Z');

type Answers = Parameters<typeof fakeGit>[1];

function deploying(
  context: ReturnType<typeof contextOf>,
  root: string,
  { answers = {}, outcome = {} }: { answers?: Answers; outcome?: Partial<ProcessOutcome> } = {},
) {
  const { git, calls } = fakeGit(root, answers);
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();
  const notices: Notice[] = [];

  const run = (environment = 'production', ref = 'main') =>
    runWithTrace(trace, () =>
      Deploy.execute({
        git,
        cleanupGit: git,
        tagGit: git,
        runner,
        signal: new AbortController().signal,
        now: () => started,
        notice: (notice) => {
          notices.push(notice);
        },
        context,
        environment,
        ref,
        forwarded: ['--fast'],
      }),
    );

  // The folder made for the deploy, as the script's working directory names it.
  const folder = () => dirname(requests.at(-1)?.cwd as string);

  return { run, calls, requests, events, trace, notices, folder };
}

async function gone(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return false;
  } catch {
    return true;
  }
}

Deno.test('Deploys.Run runs the script in a worktree of the commit, then removes it', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const { run, calls, requests, events, trace, folder } = deploying(context, root);

    const output = {
      environment: 'production',
      ref: 'main',
      commit,
      version: 'v1',
      result: 'succeeded' as const,
      exitCode: 0,
      tag: null,
    };

    const deployed = await run();

    assertEquals(deployed, { ...output, cleanup: { remaining: [], helperComplete: true } });
    assertEquals(Object.keys(deployed).at(-1), 'cleanup');
    assertEquals(requests.length, 1);

    const [{ argv, cwd, env, stdin, timeoutMs }] = requests;

    assertEquals(
      [requests[0].executable, argv, stdin, timeoutMs],
      ['/bin/sh', ['-c', 'exec "$0" "$@"', 'deploy-it', '--fast'], 'closed', 3600000],
    );

    assertEquals(cwd, `${folder()}/invocation-1`);
    assertEquals(dirname(folder()), await Deno.realPath(testRoot));
    assertEquals(await gone(folder()), true);

    assertEquals(
      [env?.ACE_DEPLOY_ENV, env?.ACE_DEPLOY_REF, env?.ACE_DEPLOY_COMMIT, env?.ACE_DEPLOY_VERSION],
      ['production', 'main', commit, 'v1'],
    );

    assertEquals(calls.includes('fetchOrigin'), true);
    assertEquals(calls.includes('pushTag') || calls.includes('createLocalTag'), false);

    // What it did beside the result is in what it returns, not in the report.
    assertEquals(trace.report, {});

    assertEquals(events, [
      'Deploys.Run started',
      'Deploys.Validate started',
      'Git.FetchCheckoutRoot started',
      'Git.FetchCheckoutRoot completed',
      'Deploys.CheckCommit started',
      'Git.FetchStatus started',
      'Git.FetchStatus completed',
      'Git.FetchOrigin started',
      'Git.FetchOrigin completed',
      'Git.ListOriginTags started',
      'Git.ListOriginTags completed',
      'Git.FetchRefFormatValid started',
      'Git.FetchRefFormatValid completed',
      'Git.FetchRefExists started',
      'Git.FetchRefExists completed',
      'Git.FetchRefExists started',
      'Git.FetchRefExists completed',
      'Git.FetchBranchOnOrigin started',
      'Git.FetchBranchOnOrigin completed',
      'Git.FetchCommit started',
      'Git.FetchCommit completed',
      'Git.FetchCommitOnOrigin started',
      'Git.FetchCommitOnOrigin completed',
      'Git.FetchDescription started',
      'Git.FetchDescription completed',
      'Deploys.CheckCommit completed',
      'Deploys.Validate completed',
      'Deploys.PrepareWorktree started',
      'Git.AddDetachedWorktree started',
      'Git.AddDetachedWorktree completed',
      'Deploys.PrepareWorktree completed',
      'Deploys.RunScript started',
      'Deploys.RunScript completed',
      'Deploys.RemoveFolder started',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Stacks.RemoveDisposableFolder started',
      'Stacks.RemoveDisposableFolder completed',
      'Git.RemoveWorktree started',
      'Git.RemoveWorktree completed',
      'Git.ListWorktrees started',
      'Git.ListWorktrees completed',
      'Deploys.RemoveFolder completed',
      'Deploys.Run completed',
    ]);
  }),
);

Deno.test('Deploys.Run records the outcome as a tag: pushed, or kept in the checkout', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const pushed = deploying(context, root);

    assertEquals((await pushed.run('pushed')).tag, 'deploy/pushed/20261031T050817Z-succeeded');
    assertEquals(pushed.calls.includes('pushTag'), true);

    assertEquals(pushed.notices, [
      { id: 'deploy_tag_pushing', tag: 'deploy/pushed/20261031T050817Z-succeeded' },
    ]);

    const kept = deploying(context, root);

    assertEquals((await kept.run('kept')).tag, 'deploy/kept/20261031T050817Z-succeeded');
    assertEquals(kept.calls.includes('createLocalTag'), true);
    assertEquals(kept.calls.includes('pushTag'), false);
  }),
);

Deno.test('Deploys.Run stops at the first check that fails, and starts nothing', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const reads = (...names: string[]) =>
      names.flatMap((name) => {
        const [op, outcome = 'completed'] = name.split(':');

        return [`Git.${op} started`, `Git.${op} ${outcome}`];
      });

    // The checkout's top, then Deploys.CheckCommit with the Git reads it made and how it ended.
    const checked = (end: 'completed' | 'rejected', ...names: string[]) => [
      ...reads('FetchCheckoutRoot'),
      'Deploys.CheckCommit started',
      ...reads(...names),
      `Deploys.CheckCommit ${end}`,
    ];

    const originAndRef = [
      'FetchStatus',
      'FetchOrigin',
      'ListOriginTags',
      'FetchRefFormatValid',
      'FetchRefExists',
      'FetchRefExists',
      'FetchBranchOnOrigin',
      'FetchCommit',
    ];

    // `between`: what Deploys.Validate logged before it rejected.
    const refusalOf = async (
      answers: Answers,
      environment = 'production',
      ref = 'main',
      between = checked('completed', ...originAndRef),
    ) => {
      const refused = deploying(context, root, { answers });
      const rejection = await assertRejects(() => refused.run(environment, ref), Rejection);

      assertEquals(refused.requests, []);
      assertEquals(refused.calls.includes('detachedWorktree'), false);
      assertEquals(refused.events, [
        'Deploys.Run started',
        'Deploys.Validate started',
        ...between,
        'Deploys.Validate rejected',
        'Deploys.Run rejected',
      ]);

      return rejection;
    };

    assertEquals((await refusalOf({}, 'ghost', 'main', [])).errors, [
      { id: 'deploy_environment_unknown' },
    ]);

    assertEquals(
      (
        await refusalOf(
          {
            git: [
              {
                argv: ['rev-parse', '--show-toplevel'],
                outcome: { exitCode: 128, stderr: 'fatal: not a git repository' },
              },
            ],
          },
          'production',
          'main',
          reads('FetchCheckoutRoot'),
        )
      ).errors,
      [{ id: 'deploy_repository_missing' }],
    );

    const dirty = await refusalOf(
      {
        git: [
          { argv: ['status'], outcome: { stdout: ' M a.txt\0?? b.txt\0' } },
          { argv: ['rev-parse', '--verify'], outcome: { exitCode: 1 } },
        ],
      },
      'production',
      'main',
      checked('completed', 'FetchStatus'),
    );

    assertEquals(dirty.errors, [{ id: 'deploy_tree_dirty' }]);
    assertEquals(dirty.details, { stderr: ' M a.txt\n?? b.txt', exitCode: null, truncated: false });

    const unfetched = await refusalOf(
      { git: [{ argv: ['fetch'], outcome: { exitCode: 128, stderr: 'no route' } }] },
      'production',
      'main',
      checked('completed', 'FetchStatus', 'FetchOrigin:rejected'),
    );

    assertEquals(unfetched.errors, [{ id: 'deploy_fetch_failed' }]);

    assertEquals(unfetched.details, {
      stderr: 'no route',
      exitCode: 128,
      truncated: false,
      tool: 'git',
    });

    const silent = await refusalOf(
      { git: [{ argv: ['ls-remote'], outcome: { timedOut: true, exitCode: null } }] },
      'production',
      'main',
      checked('completed', 'FetchStatus', 'FetchOrigin', 'ListOriginTags:rejected'),
    );

    assertEquals(silent.errors, [{ id: 'deploy_fetch_failed' }]);
    assertEquals(silent.details?.stderr, 'Origin did not answer within the deadline.');
    assertEquals(
      (
        await refusalOf(
          {},
          'production',
          '-x',
          checked('completed', 'FetchStatus', 'FetchOrigin', 'ListOriginTags'),
        )
      ).errors,
      [{ id: 'deploy_ref_invalid' }],
    );

    assertEquals(
      (await refusalOf({ git: [{ argv: ['rev-parse', '--verify'], outcome: { exitCode: 1 } }] }))
        .errors,
      [{ id: 'deploy_ref_unresolved' }],
    );

    const moved = await refusalOf({
      git: [
        { argv: ['show-ref', 'refs/tags/main'], outcome: { exitCode: 0 } },
        {
          argv: ['ls-remote', '--tags', 'origin'],
          outcome: { stdout: 'def456\trefs/tags/main\n' },
        },
      ],
    });

    assertEquals(moved.errors, [{ id: 'deploy_tag_differs' }]);

    const unpublished = await refusalOf(
      { git: [{ argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } }] },
      'production',
      'main',
      checked('completed', ...originAndRef, 'FetchCommitOnOrigin', 'FetchCommitReachable'),
    );

    assertEquals(unpublished.errors, [{ id: 'deploy_commit_unpublished' }]);

    // The project sits one folder below the top of its checkout.
    const below = await refusalOf(
      {
        git: [
          { argv: ['rev-parse', '--show-toplevel'], outcome: { stdout: `${dirname(root)}\n` } },
          { argv: ['ls-tree', basename(root)], outcome: { stdout: '' } },
        ],
      },
      'scripted',
      'main',
      checked(
        'completed',
        ...originAndRef,
        'FetchCommitOnOrigin',
        'FetchDescription',
        'FetchFolderExists',
      ),
    );

    assertEquals(below.errors, [{ id: 'deploy_folder_missing', folder: basename(root) }]);

    assertEquals(
      (
        await refusalOf(
          { git: [{ argv: ['ls-tree', 'deploy.sh'], outcome: { stdout: '' } }] },
          'scripted',
          'main',
          checked(
            'completed',
            ...originAndRef,
            'FetchCommitOnOrigin',
            'FetchDescription',
            'FetchFileMode',
          ),
        )
      ).errors,
      [{ id: 'deploy_script_missing', script: 'deploy.sh' }],
    );

    const cancelled = {
      git: [{ argv: ['fetch'], outcome: { cancelled: true, exitCode: null } }],
    };

    assertEquals(
      (
        await refusalOf(
          cancelled,
          'production',
          'main',
          checked('rejected', 'FetchStatus', 'FetchOrigin:rejected'),
        )
      ).errors,
      [{ id: 'operation_cancelled' }],
    );
  }),
);

Deno.test('Deploys.Run rejects a script that failed, was cancelled or ran out of time', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const failed = deploying(context, root, { outcome: { exitCode: 3 } });
    const rejection = await assertRejects(() => failed.run(), Rejection);

    assertEquals(rejection.errors, [{ id: 'deploy_failed' }]);
    assertEquals(rejection.details, { stderr: '', exitCode: 3, truncated: false });
    assertEquals(await gone(failed.folder()), true);
    assertEquals(failed.trace.report, {});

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
      cleanupRemaining: [],
      cleanupHelperComplete: true,
    });

    assertEquals(Object.keys(rejection.fields), [
      'childExitCode',
      'deploy',
      'cleanupRemaining',
      'cleanupHelperComplete',
    ]);

    const cancelled = deploying(context, root, { outcome: { exitCode: null, cancelled: true } });

    assertEquals((await assertRejects(() => cancelled.run(), Rejection)).errors, [
      { id: 'operation_cancelled' },
    ]);

    const late = deploying(context, root, { outcome: { exitCode: null, timedOut: true } });
    const timedOut = await assertRejects(() => late.run('kept'), Rejection);

    assertEquals(timedOut.errors, [{ id: 'operation_timeout' }]);
    assertEquals(timedOut.details, undefined);

    assertEquals(
      (timedOut.fields.deploy as { tag: string }).tag,
      'deploy/kept/20261031T050817Z-timed_out',
    );
  }),
);

Deno.test('Deploys.Run rejects when the worktree cannot be made or the folder runs nothing', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const unmade = deploying(context, root, {
      answers: {
        git: [{ argv: ['worktree', 'add'], outcome: { exitCode: 128, stderr: 'locked' } }],
      },
    });

    const rejection = await assertRejects(() => unmade.run(), Rejection);

    assertEquals(rejection.errors, [{ id: 'deploy_worktree_failed' }]);

    assertEquals(rejection.details, {
      stderr: 'locked',
      exitCode: 128,
      truncated: false,
      tool: 'git',
    });

    assertEquals(unmade.requests, []);

    const stopped = deploying(context, root, {
      answers: {
        git: [{ argv: ['worktree', 'add'], outcome: { cancelled: true, exitCode: null } }],
      },
    });

    assertEquals((await assertRejects(() => stopped.run(), Rejection)).errors, [
      { id: 'operation_cancelled' },
    ]);

    // The probe is the only program started: its refusal means the folder runs nothing.
    const mounted = deploying(context, root, { outcome: { exitCode: 126 } });
    const unusable = await assertRejects(() => mounted.run('scripted'), Rejection);

    assertEquals(unusable.errors, [
      { id: 'deploy_temp_not_executable', folder: await Deno.realPath(testRoot), reason: 'exited' },
    ]);

    assertEquals(mounted.requests.length, 1);
    assertEquals(mounted.calls.includes('detachedWorktree'), false);
  }),
);

Deno.test('Deploys.Run leaves no temporary folder behind when preparing it hits a defect', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const folders = async () => {
      const names: string[] = [];

      for await (const entry of Deno.readDir(testRoot)) {
        if (entry.name.startsWith('ace-deploy-')) {
          names.push(entry.name);
        }
      }

      return names.sort();
    };

    const before = await folders();

    const broken = deploying(context, root, {
      answers: {
        git: [
          {
            argv: ['worktree', 'add'],
            outcome: () => {
              throw new TypeError('a defect');
            },
          },
        ],
      },
    });

    const defect = await assertRejects(() => broken.run(), TypeError);

    assertEquals(defect.message, 'a defect');
    assertEquals(await folders(), before);
  }),
);

Deno.test('Deploys.Run adds a tag that could not be recorded to the outcome', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const refusal = { exitCode: 128, stderr: 'remote hung up' };

    const unpushed = deploying(context, root, {
      answers: { git: [{ argv: ['push'], outcome: refusal }] },
    });

    const tag = 'deploy/pushed/20261031T050817Z-succeeded';

    const pushRefused = await assertRejects(() => unpushed.run('pushed'), Rejection);

    assertEquals(pushRefused.errors, [{ id: 'deploy_tag_push_failed' }]);

    assertEquals(pushRefused.fields.tagPush, {
      tag,
      command: pushTagCommand(root, commit, tag),
      stderr: 'remote hung up',
      recorded: true,
    });

    assertEquals(Object.keys(pushRefused.fields), [
      'childExitCode',
      'deploy',
      'tagPush',
      'cleanupRemaining',
      'cleanupHelperComplete',
    ]);

    const abandoned = deploying(context, root, {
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

    assertEquals(
      [
        (both.fields.tagPush as Record<string, unknown>).recorded,
        (both.fields.tagPush as Record<string, unknown>).reason,
      ],
      [false, 'The push hit its deadline of 120 seconds.'],
    );

    const unkept = deploying(context, root, {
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

Deno.test('Deploys.Run adds a folder it could not remove to the outcome', () =>
  withProject(deploy, {}, async ({ root, context }) => {
    const answers = {
      git: [
        { argv: ['worktree', 'list'], outcome: { exitCode: 128, stderr: 'fatal: bad object' } },
      ],
    };

    const left = deploying(context, root, { answers });
    const rejection = await assertRejects(() => left.run(), Rejection);

    assertEquals(rejection.errors, [{ id: 'cleanup_incomplete' }]);

    assertEquals(rejection.fields, {
      childExitCode: 0,
      deploy: {
        environment: 'production',
        ref: 'main',
        commit,
        version: 'v1',
        result: 'succeeded',
        exitCode: 0,
        tag: null,
      },
      cleanupRemaining: [],
      cleanupHelperComplete: true,
      cleanupComplete: false,
      worktree: left.folder(),
    });

    assertEquals(Object.keys(rejection.fields), [
      'childExitCode',
      'deploy',
      'cleanupRemaining',
      'cleanupHelperComplete',
      'cleanupComplete',
      'worktree',
    ]);

    const failed = deploying(context, root, { answers, outcome: { exitCode: 3 } });
    const both = await assertRejects(() => failed.run(), Rejection);

    assertEquals(both.errors, [{ id: 'deploy_failed' }, { id: 'cleanup_incomplete' }]);
    assertEquals(both.details, undefined);
    assertEquals(both.fields.worktree, failed.folder());
  }),
);
