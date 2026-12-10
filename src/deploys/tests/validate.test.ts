import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Validate } from '@/deploys/operations/validate.ts';
import { commit, fakeGit, withProject } from '@/deploys/tests/fakes.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'] },
  loaded: { argv: ['deploy-it'], environmentFiles: ['loaded.env'] },
  refused: { argv: ['deploy-it'], environmentFiles: ['refused.env'] },
};

const files = {
  'loaded.env': { text: 'TOKEN=secret\n' },
  'refused.env': { text: 'LD_PRELOAD=/tmp/x.so\n' },
};

type Answers = Parameters<typeof fakeGit>[1];

function validating(context: ReturnType<typeof contextOf>, root: string, answers: Answers = {}) {
  const { git, calls } = fakeGit(root, answers);
  const { trace, events } = tracing();

  const validate = (fetching: boolean, environment = 'production') =>
    runWithTrace(trace, () =>
      Validate.execute({
        git,
        context,
        environment,
        ref: 'main',
        forwarded: ['--fast'],
        fetching,
      }),
    );

  return { validate, calls, events };
}

Deno.test('Deploys.Validate gives what the checks found, with fetching or without', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const fetching = validating(context, root);
    const found = await fetching.validate(true, 'loaded');

    assertEquals(
      [found.commit, found.version, found.command, found.values, found.refusal],
      [commit, 'v1', ['deploy-it', '--fast'], { TOKEN: 'secret' }, null],
    );

    assertEquals(
      found.checks.map(({ name, error }) => [name, error]),
      [
        ['environment is declared', null],
        ['working tree is clean', null],
        ['origin was fetched', null],
        ['ref resolves to a commit', null],
        ['commit is on origin', null],
        ['environment file loaded.env', null],
        ['variables can be passed on', null],
        ['values can be passed on', null],
      ],
    );

    assertEquals(fetching.calls.includes('fetchOrigin'), true);
    assertEquals(fetching.events, [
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
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Deploys.Validate completed',
    ]);

    const planning = validating(context, root);

    assertEquals((await planning.validate(false)).commit, commit);
    assertEquals(planning.calls.includes('fetchOrigin'), false);
  }),
);

Deno.test(
  'Deploys.Validate with fetching raises the first failed check and reads nothing after',
  () =>
    withProject(deploy, files, async ({ root, context }) => {
      const { validate, calls, events } = validating(context, root, {
        git: [
          { argv: ['status'], outcome: { stdout: ' M a.txt\0' } },
          { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
        ],
      });

      const rejection = await assertRejects(() => validate(true), Rejection);

      assertEquals(rejection.errors, [{ id: 'deploy_tree_dirty' }]);
      assertEquals(rejection.details, { stderr: ' M a.txt', exitCode: null, truncated: false });
      assertEquals(calls, ['checkoutTop', 'status']);
      assertEquals(events, [
        'Deploys.Validate started',
        'Git.FetchCheckoutRoot started',
        'Git.FetchCheckoutRoot completed',
        'Deploys.CheckCommit started',
        'Git.FetchStatus started',
        'Git.FetchStatus completed',
        'Deploys.CheckCommit completed',
        'Deploys.Validate rejected',
      ]);

      const unknown = validating(context, root);

      assertEquals((await assertRejects(() => unknown.validate(true, 'ghost'), Rejection)).errors, [
        { id: 'deploy_environment_unknown' },
      ]);

      assertEquals(unknown.calls, []);
    }),
);

Deno.test('Deploys.Validate without fetching gives every failed check instead of raising', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { validate, events } = validating(context, root, {
      git: [
        { argv: ['status'], outcome: { stdout: ' M a.txt\0' } },
        { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
      ],
    });

    const found = await validate(false);

    assertEquals(
      found.checks.flatMap(({ error }) => (error ? [error] : [])),
      [{ id: 'deploy_tree_dirty' }, { id: 'deploy_commit_unpublished' }],
    );

    assertEquals(found.changes, [' M a.txt']);
    assertEquals(found.refusal?.errors, [{ id: 'deploy_tree_dirty' }]);
    assertEquals(events, [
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
      'Deploys.CheckCommit completed',
      'Deploys.Validate completed',
    ]);
  }),
);

Deno.test('Deploys.Validate refuses a variable that cannot be passed on, naming it', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const rejection = await assertRejects(
      () => validating(context, root).validate(true, 'refused'),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'deploy_environment_refused', variable: 'LD_PRELOAD' }]);
  }),
);
