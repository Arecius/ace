import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Plan } from '@/deploys/operations/plan.ts';
import { commit, fakeGit, withProject } from '@/deploys/tests/fakes.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'] },
  scripted: { script: 'deploy.sh', environmentFiles: ['prod.env', 'bad.env'], tags: 'local' },
};

const files = { 'bad.env': { text: 'not a variable\n' } };

type Answers = Parameters<typeof fakeGit>[1];

function planning(context: ReturnType<typeof contextOf>, root: string, answers: Answers = {}) {
  const { git, calls } = fakeGit(root, answers);
  const { trace, events } = tracing();

  const plan = (environment = 'production', ref = 'main') =>
    runWithTrace(trace, () =>
      Plan.execute({ git, context, environment, ref, forwarded: ['--fast'] }),
    );

  return { plan, calls, events, trace };
}

Deno.test('Deploys.Plan gives what a deploy would run, with every check, and fetches nothing', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { plan, calls, events, trace } = planning(context, root);

    assertEquals(await plan(), {
      environment: 'production',
      ref: 'main',
      commit,
      version: 'v1',
      repository: root,
      command: ['deploy-it', '--fast'],
      environmentFiles: [],
      environmentVariables: [],
      timeoutSeconds: 3600,
      tagPrefix: 'deploy/production/',
      tags: 'push',
      fetched: false,
      ready: true,
      checks: [
        { name: 'environment is declared', error: null },
        { name: 'working tree is clean', error: null },
        { name: 'ref resolves to a commit', error: null },
        { name: 'commit is on origin', error: null },
        { name: 'variables can be passed on', error: null },
        { name: 'values can be passed on', error: null },
      ],
      changes: [],
    });

    assertEquals(calls.includes('fetchOrigin'), false);
    assertEquals(trace.report, {});
    assertEquals(events, [
      'Deploys.Plan started',
      'Deploys.Validate started',
      'Git.FetchCheckoutRoot started',
      'Git.FetchCheckoutRoot completed',
      'Deploys.CheckCommit started',
      'Git.FetchStatus started',
      'Git.FetchStatus completed',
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
      'Deploys.Plan completed',
    ]);
  }),
);

Deno.test('Deploys.Plan says what a local tag alone cannot confirm', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { plan } = planning(context, root, {
      git: [
        { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
        {
          argv: ['for-each-ref', 'refs/tags/'],
          outcome: { stdout: 'deploy/production/20261031T050817Z-succeeded\nv1\n' },
        },
      ],
    });

    assertEquals((await plan()).checks[3], {
      name: 'commit is on origin',
      error: null,
      note: 'only a local tag reaches it, and that cannot be confirmed without the network; ace deploy will confirm it against origin',
    });
  }),
);

Deno.test('Deploys.Plan rejects with every failed check at once, and the plan', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const dirty = planning(context, root, {
      git: [
        { argv: ['status'], outcome: { stdout: ' M a.txt\0' } },
        { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
        {
          argv: ['for-each-ref', 'refs/tags/'],
          outcome: { stdout: 'deploy/production/20261031T050817Z-succeeded\n' },
        },
        {
          argv: ['ls-tree', 'deploy.sh'],
          outcome: { stdout: `100644 blob ${commit}\tdeploy.sh\n` },
        },
      ],
    });

    const rejection = await assertRejects(() => dirty.plan('scripted'), Rejection);

    assertEquals(rejection.errors, [
      { id: 'deploy_tree_dirty' },
      { id: 'deploy_commit_unpublished' },
      { id: 'deploy_script_not_executable', script: 'deploy.sh' },
      { id: 'deploy_environment_file_missing', file: 'prod.env' },
      { id: 'deploy_environment_file_malformed', file: 'bad.env' },
    ]);

    const plan = rejection.fields.plan as Record<string, unknown>;

    assertEquals(Object.keys(rejection.fields), ['plan']);

    assertEquals(
      [plan.environment, plan.ready, plan.changes, plan.commit, plan.tags, plan.command],
      ['scripted', false, [' M a.txt'], commit, 'local', ['./deploy.sh', '--fast']],
    );

    assertEquals(dirty.trace.report, {});
    assertEquals(dirty.events, [
      'Deploys.Plan started',
      'Deploys.Validate started',
      'Git.FetchCheckoutRoot started',
      'Git.FetchCheckoutRoot completed',
      'Deploys.CheckCommit started',
      'Git.FetchStatus started',
      'Git.FetchStatus completed',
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
      'Git.ListLocalTagsHolding started',
      'Git.ListLocalTagsHolding completed',
      'Git.FetchDescription started',
      'Git.FetchDescription completed',
      'Git.FetchFileMode started',
      'Git.FetchFileMode completed',
      'Deploys.CheckCommit completed',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles rejected',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles rejected',
      'Deploys.Validate completed',
      'Deploys.Plan rejected',
    ]);
  }),
);

Deno.test('Deploys.Plan names each thing the environment, the ref or the commit lacks', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const refusalsOf = async (answers: Answers, environment = 'production', ref = 'main') =>
      (
        await assertRejects(
          () => planning(context, root, answers).plan(environment, ref),
          Rejection,
        )
      ).errors.filter(({ id }) => !id.startsWith('deploy_environment_file_'));

    assertEquals(await refusalsOf({}, 'ghost'), [{ id: 'deploy_environment_unknown' }]);
    assertEquals(
      await refusalsOf({
        git: [
          {
            argv: ['rev-parse', '--show-toplevel'],
            outcome: { exitCode: 128, stderr: 'fatal: not a git repository' },
          },
        ],
      }),
      [{ id: 'deploy_repository_missing' }],
    );

    assertEquals(await refusalsOf({}, 'production', '-x'), [{ id: 'deploy_ref_invalid' }]);
    assertEquals(
      await refusalsOf({ git: [{ argv: ['rev-parse', '--verify'], outcome: { exitCode: 1 } }] }),
      [{ id: 'deploy_ref_unresolved' }],
    );

    assertEquals(
      await refusalsOf({
        git: [
          { argv: ['show-ref'], outcome: { exitCode: 0 } },
          {
            argv: ['for-each-ref', 'refs/remotes/origin/main'],
            outcome: { stdout: 'refs/remotes/origin/main \n' },
          },
        ],
      }),
      [{ id: 'deploy_ref_ambiguous' }],
    );

    const localOnly = { argv: ['show-ref', 'refs/heads/main'], outcome: { exitCode: 0 } };

    assertEquals(await refusalsOf({ git: [localOnly] }), [{ id: 'deploy_commit_unpublished' }]);

    const differs = {
      argv: ['rev-parse', 'refs/heads/main^{commit}'],
      outcome: { stdout: 'def456\n' },
    };

    const onOrigin = {
      argv: ['for-each-ref', 'refs/remotes/origin/main'],
      outcome: { stdout: 'refs/remotes/origin/main \n' },
    };

    assertEquals(await refusalsOf({ git: [localOnly, onOrigin, differs] }), [
      { id: 'deploy_branch_differs' },
    ]);

    assertEquals(
      await refusalsOf(
        { git: [{ argv: ['ls-tree', 'deploy.sh'], outcome: { stdout: '' } }] },
        'scripted',
      ),
      [{ id: 'deploy_script_missing', script: 'deploy.sh' }],
    );

    assertEquals(
      await refusalsOf(
        {
          git: [
            {
              argv: ['ls-tree', 'deploy.sh'],
              outcome: { stdout: `100644 blob ${commit}\tdeploy.sh\n` },
            },
          ],
        },
        'scripted',
      ),
      [{ id: 'deploy_script_not_executable', script: 'deploy.sh' }],
    );
  }),
);

Deno.test('Deploys.Plan passes on what Git refuses, with no plan', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { plan } = planning(context, root, {
      git: [{ argv: ['describe'], outcome: { cancelled: true, exitCode: null } }],
    });

    const rejection = await assertRejects(() => plan(), Rejection);

    assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(rejection.fields, {});
  }),
);
