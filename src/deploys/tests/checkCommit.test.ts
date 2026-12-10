import { assertEquals, assertRejects } from '@std/assert';
import { Rejection, rejectionError } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { type Definition, type Recorder } from '@/deploys/lib/checks.ts';
import { CheckCommit, type Inspection } from '@/deploys/operations/checkCommit.ts';
import { commit, fakeGit } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

type Answers = Parameters<typeof fakeGit>[1];

const unconfirmed =
  'only a local tag reaches it, and that cannot be confirmed without the network; ace deploy will confirm it against origin';

function checking(
  answers: Answers = {},
  {
    fetching = false,
    folder = '',
    script,
  }: { fetching?: boolean; folder?: string; script?: string } = {},
) {
  const { git, calls, requests } = fakeGit('/repository', answers);

  const inspection: Inspection = {
    checks: [],
    changes: [],
    commit: null,
    version: null,
    command: null,
    repository: '/repository',
    folder,
    timeoutSeconds: null,
    environmentFiles: [],
    values: {},
    refusal: null,
  };

  const record: Recorder = (name, given) => {
    inspection.checks.push({ name, error: given === null ? null : rejectionError(given) });
  };

  const definition = script ? ({ script } as unknown as Definition) : undefined;
  const stopped = () => fetching && inspection.checks.some(({ error }) => error);

  const run = () =>
    CheckCommit.execute({
      git,
      root: '/repository',
      ref: 'main',
      definition,
      inspection,
      record,
      fetching,
      stopped,
    });

  return { run, calls, requests, inspection };
}

const summary = ({ checks }: Inspection) =>
  checks.map(({ name, error }) => [name, error?.id ?? null]);

Deno.test(
  'Deploys.CheckCommit records each check of a clean, published commit, and what it found',
  async () => {
    const { run, inspection, calls } = checking({}, { fetching: true });

    await run();

    assertEquals(summary(inspection), [
      ['working tree is clean', null],
      ['origin was fetched', null],
      ['ref resolves to a commit', null],
      ['commit is on origin', null],
    ]);

    assertEquals([inspection.commit, inspection.version], [commit, 'v1']);
    assertEquals(calls.slice(0, 3), ['status', 'fetchOrigin', 'originTags']);
  },
);

Deno.test(
  'Deploys.CheckCommit stops at a dirty tree when asked to, and goes on otherwise',
  async () => {
    const dirty = { git: [{ argv: ['status'], outcome: { stdout: ' M a.txt\0' } }] };
    const stopping = checking(dirty, { fetching: true });

    await stopping.run();

    assertEquals(summary(stopping.inspection), [['working tree is clean', 'deploy_tree_dirty']]);
    assertEquals(stopping.inspection.changes, [' M a.txt']);
    assertEquals(stopping.inspection.commit, null);

    const planning = checking(dirty);

    await planning.run();

    assertEquals(
      summary(planning.inspection).map(([name]) => name),
      ['working tree is clean', 'ref resolves to a commit', 'commit is on origin'],
    );

    assertEquals(planning.inspection.commit, commit);
  },
);

Deno.test(
  'Deploys.CheckCommit says what a local tag alone could not confirm, and ignores deploy tags',
  async () => {
    const tagged = checking({
      git: [
        { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
        {
          argv: ['for-each-ref', 'refs/tags/'],
          outcome: { stdout: 'v1.0\ndeploy/production/20261031T050817Z-succeeded\n' },
        },
      ],
    });

    await tagged.run();

    assertEquals(tagged.inspection.checks.at(-1), {
      name: 'commit is on origin',
      error: null,
      note: unconfirmed,
    });

    const deployed = checking({
      git: [
        { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
        {
          argv: ['for-each-ref', 'refs/tags/'],
          outcome: { stdout: 'deploy/production/20261031T050817Z-succeeded\n' },
        },
      ],
    });

    await deployed.run();

    assertEquals(summary(deployed.inspection).at(-1), [
      'commit is on origin',
      'deploy_commit_unpublished',
    ]);
  },
);

Deno.test(
  'Deploys.CheckCommit asks origin what its tags reach, leaving out deploy tags',
  async () => {
    const { run, inspection, requests } = checking(
      {
        git: [
          { argv: ['for-each-ref', '--count=1'], outcome: { stdout: '' } },
          {
            argv: ['ls-remote', '--tags', 'origin'],
            outcome: {
              stdout: [
                'aaa111\trefs/tags/v1.0',
                'bbb222\trefs/tags/deploy/production/20261031T050817Z-succeeded',
              ].join('\n'),
            },
          },
          { argv: ['rev-list'], outcome: { stdout: '0\n' } },
        ],
      },
      { fetching: true },
    );

    await run();

    assertEquals(
      requests.filter((argv) => argv.includes('rev-list')),
      [['-C', '/repository', 'rev-list', '--count', '--ignore-missing', commit, '--not', 'aaa111']],
    );

    assertEquals(summary(inspection).at(-1), ['commit is on origin', null]);
  },
);

Deno.test('Deploys.CheckCommit refuses a tag that points elsewhere on origin', async () => {
  const { run, inspection } = checking(
    {
      git: [
        { argv: ['show-ref', 'refs/tags/main'], outcome: { exitCode: 0 } },
        {
          argv: ['ls-remote', '--tags', 'origin'],
          outcome: { stdout: 'def456\trefs/tags/main\n' },
        },
      ],
    },
    { fetching: true },
  );

  await run();

  assertEquals(summary(inspection).at(-1), ['tag is the same on origin', 'deploy_tag_differs']);
});

Deno.test('Deploys.CheckCommit checks the folder and the script at the commit', async () => {
  const absent = checking(
    { git: [{ argv: ['ls-tree', 'sub'], outcome: { stdout: '' } }] },
    { folder: 'sub', script: './deploy.sh' },
  );

  await absent.run();
  assertEquals(absent.inspection.checks.at(-1), {
    name: 'folder exists at the commit',
    error: { id: 'deploy_folder_missing', folder: 'sub' },
  });

  const missing = checking(
    { git: [{ argv: ['ls-tree', 'deploy.sh'], outcome: { stdout: '' } }] },
    { script: './deploy.sh' },
  );

  await missing.run();
  assertEquals(missing.inspection.checks.at(-1), {
    name: 'script exists at the commit',
    error: { id: 'deploy_script_missing', script: 'deploy.sh' },
  });

  const plain = checking(
    {
      git: [
        {
          argv: ['ls-tree', 'deploy.sh'],
          outcome: { stdout: `100644 blob ${commit}\tdeploy.sh\n` },
        },
      ],
    },
    { script: 'deploy.sh' },
  );

  await plain.run();

  assertEquals(plain.inspection.checks.at(-1), {
    name: 'script is executable at the commit',
    error: { id: 'deploy_script_not_executable', script: 'deploy.sh' },
  });

  const fine = checking({}, { folder: 'sub', script: 'deploy.sh' });

  await fine.run();

  assertEquals(summary(fine.inspection).slice(-2), [
    ['folder exists at the commit', null],
    ['script is executable at the commit', null],
  ]);
});

Deno.test(
  'Deploys.CheckCommit logs its start and end, and a Git that cannot answer passes through',
  async () => {
    const answered = checking();
    const { trace, events } = tracing();

    await runWithTrace(trace, answered.run);

    assertEquals(events, [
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
    ]);

    const silent = checking({
      git: [
        { argv: ['status'], outcome: { exitCode: 128, stderr: 'fatal: not a git repository' } },
      ],
    });

    const refused = tracing();
    const rejection = await assertRejects(() => runWithTrace(refused.trace, silent.run), Rejection);

    assertEquals(rejection.errors, [{ id: 'git_failed' }]);
    assertEquals(refused.events, [
      'Deploys.CheckCommit started',
      'Git.FetchStatus started',
      'Git.FetchStatus rejected',
      'Deploys.CheckCommit rejected',
    ]);

    assertEquals(silent.inspection.checks, []);
  },
);
