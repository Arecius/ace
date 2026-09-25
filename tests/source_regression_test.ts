import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';

async function git(cwd: string, args: string[]): Promise<string> {
  const status = await new Deno.Command('git', { args, cwd }).output();

  if (!status.success) {
    throw new Error(new TextDecoder().decode(status.stderr));
  }

  return new TextDecoder().decode(status.stdout);
}

async function fixture(lines: string[], files: Record<string, string> = {}) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot });
  const primary = join(root, 'primary');

  await Deno.mkdir(primary);
  await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(join(primary, 'ace.yaml'), lines.join('\n'));

  for (const [path, content] of Object.entries(files)) {
    await Deno.mkdir(join(primary, path, '..'), { recursive: true });
    await Deno.writeTextFile(join(primary, path), content);
  }

  await git(primary, ['init', '--initial-branch=main']);
  await git(primary, ['config', 'user.email', 'fixture@example.test']);
  await git(primary, ['config', 'user.name', 'Fixture']);
  await git(primary, ['add', '.']);
  await git(primary, ['commit', '-m', 'fixture']);

  return { root, primary, state: createState(join(root, 'state')) };
}

function manifest(id: string, environmentFiles?: string): string[] {
  return [
    'schemaVersion: 1',
    `project: { id: ${id} }`,
    'compose: { files: [compose.yaml] }',
    'repositories:',
    '  app:',
    '    path: .',
    '    baseRef: main',
    ...(environmentFiles ? [`    environmentFiles: [${environmentFiles}]`] : []),
    'defaults: { services: [web] }',
  ];
}

function workspace(root: string): Workspace {
  return {
    id: crypto.randomUUID(),
    installationId: crypto.randomUUID(),
    name: 'feature',
    root,
    composeProject: 'fixture',
    selectedServices: ['web'],
    profiles: [],
    repositories: {},
    definitionHash: 'fixture',
    state: 'creating',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };
}

function trace(): Trace {
  return {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

async function journal(state: State, operationId: string) {
  const content = await Deno.readTextFile(
    join(state.directory, 'journals', `${operationId}.jsonl`),
  );

  return content
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .map(({ step, target, outcome, errors }) => ({ step, target, outcome, errors }));
}

async function worktrees(primary: string): Promise<string[]> {
  const listed = await git(primary, ['worktree', 'list', '--porcelain']);

  return listed
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

function processOutcome(overrides: Partial<ProcessOutcome>): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

function injectingRunner(inject: (request: ProcessRequest) => ProcessOutcome | null) {
  const real = createProcessRunner();
  const calls: string[][] = [];

  const runner: ProcessRunner = {
    run(request) {
      calls.push(request.argv);
      const injected = inject(request);

      return injected
        ? Promise.resolve({ success: true, data: injected, errors: [] })
        : real.run(request);
    },
  };

  return { runner, calls };
}

Deno.test('primary-sourced directory env file fails before any worktree is created', async () => {
  const { root, primary, state } = await fixture(
    manifest(
      'primary-directory',
      '{ source: envdir, destination: .env, workspaceSource: primary }',
    ),
    { 'envdir/key.txt': 'value\n' },
  );

  try {
    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);
    const run = trace();

    const result = await createSourceMaterializer({
      state,
      trace: run,
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: workspace(join(root, 'feature')),
      repositories: ['app'],
      branches: { app: 'feature' },
    });

    assertEquals(result, { success: false, errors: ['source_missing'] });
    await assertRejects(() => Deno.stat(join(root, 'feature')), Deno.errors.NotFound);
    assertEquals(await worktrees(primary), [await Deno.realPath(primary)]);
    assertEquals(await journal(state, run.invocationId), [
      {
        step: 'validate_source',
        target: join(primary, 'envdir'),
        outcome: 'failed',
        errors: ['source_missing'],
      },
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'workspace directory env file leaves no target and journals the retained worktree',
  async () => {
    const { root, primary, state } = await fixture(
      manifest('workspace-directory', '{ source: envdir, destination: .env }'),
      { 'envdir/key.txt': 'value\n' },
    );

    try {
      const project = await loadProject(join(primary, 'ace.yaml'));
      assert(project.success);
      const run = trace();
      const feature = join(root, 'feature');

      const result = await createSourceMaterializer({
        state,
        trace: run,
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      }).materialize({
        project: project.data,
        workspace: workspace(feature),
        repositories: ['app'],
        branches: { app: 'feature' },
      });

      assertEquals(result.success, false);
      assertEquals(result.errors, ['source_missing']);
      assert('retained' in result);
      assertEquals(
        result.retained?.resources.map(({ id }) => id),
        [feature],
      );

      await assertRejects(() => Deno.stat(join(feature, '.env')), Deno.errors.NotFound);
      await assertRejects(
        () => Deno.stat(join(feature, '.ace', 'workspace.json')),
        Deno.errors.NotFound,
      );

      assertEquals(await journal(state, run.invocationId), [
        { step: 'worktree_add', target: feature, outcome: 'intent', errors: [] },
        { step: 'worktree_add', target: feature, outcome: 'completed', errors: [] },
        {
          step: 'validate_source',
          target: join(feature, 'envdir'),
          outcome: 'failed',
          errors: ['source_missing'],
        },
        {
          step: 'retain_worktree',
          target: feature,
          outcome: 'retained',
          errors: ['source_missing'],
        },
      ]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('an existing env destination is skipped without leaking the source handle', async () => {
  const { root, primary, state } = await fixture(
    manifest('existing-destination', '{ source: .env.example, destination: .env }'),
    { '.env.example': 'VALUE=example\n', '.env': 'VALUE=committed\n' },
  );

  try {
    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);

    const result = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: workspace(join(root, 'feature')),
      repositories: ['app'],
      branches: { app: 'feature' },
    });

    assertEquals(result.success, true);
    assertEquals(await Deno.readTextFile(join(root, 'feature', '.env')), 'VALUE=committed\n');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('expansion reusing a recorded marker keeps its original provenance', async () => {
  const { root, primary, state } = await fixture(manifest('marker-provenance'));

  try {
    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);
    const feature = workspace(join(root, 'feature'));
    const marker = join(root, 'feature', '.ace', 'workspace.json');
    const first = trace();

    const created = await createSourceMaterializer({
      state,
      trace: first,
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: feature,
      repositories: ['app'],
      branches: { app: 'feature' },
    });

    assert(created.success);
    const content = await Deno.readTextFile(marker);

    const expanded = await createSourceMaterializer({
      state,
      trace: trace(),
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: {
        ...feature,
        repositories: created.data.repositories,
        resources: created.data.resources,
      },
      repositories: ['app'],
      branches: {},
    });

    assert(expanded.success);
    assertEquals(
      expanded.data.resources.filter((resource) => resource.id === marker),
      [
        {
          kind: 'file',
          id: marker,
          ownership: 'workspace',
          persistent: false,
          createdByOperation: first.invocationId,
          state: 'present',
        },
      ],
    );

    assertEquals(await Deno.readTextFile(marker), content);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a cancelled remote-HEAD lookup stops with operation_cancelled', async () => {
  const { root, primary } = await fixture(manifest('cancelled-head'));

  try {
    const { runner, calls } = injectingRunner(({ argv }) =>
      argv.includes('symbolic-ref') ? processOutcome({ exitCode: null, cancelled: true }) : null,
    );

    const result = await createGit({ runner, signal: new AbortController().signal }).worktree({
      primaryPath: await Deno.realPath(primary),
      workspacePath: join(root, 'feature'),
      branch: 'feature',
      baseRef: '',
    });

    assertEquals(result, { success: false, errors: ['operation_cancelled'] });
    assertEquals(
      calls.filter((argv) => argv.includes('worktree')),
      [],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a timed-out local-ref lookup stops before worktree creation', async () => {
  const { root, primary, state } = await fixture(manifest('timed-out-ref'));

  try {
    const project = await loadProject(join(primary, 'ace.yaml'));
    assert(project.success);

    const { runner, calls } = injectingRunner(({ argv }) =>
      argv.includes('refs/heads/feature')
        ? processOutcome({ exitCode: null, signal: 'SIGKILL', timedOut: true })
        : null,
    );

    const result = await createSourceMaterializer({
      state,
      trace: trace(),
      runner,
      signal: new AbortController().signal,
    }).materialize({
      project: project.data,
      workspace: workspace(join(root, 'feature')),
      repositories: ['app'],
      branches: { app: 'feature' },
    });

    assertEquals(result, { success: false, errors: ['operation_timeout'] });
    assertEquals(
      calls.filter((argv) => argv.includes('worktree')),
      [],
    );

    assertEquals(await worktrees(primary), [await Deno.realPath(primary)]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('ref probe failures other than absence stop with their own identifier', async () => {
  const { root, primary } = await fixture(manifest('ref-probe-failures'));

  try {
    const primaryPath = await Deno.realPath(primary);

    const worktree = (inject: (request: ProcessRequest) => ProcessOutcome | null) => {
      const { runner, calls } = injectingRunner(inject);

      return createGit({ runner, signal: new AbortController().signal })
        .worktree({
          primaryPath,
          workspacePath: join(root, 'feature'),
          branch: 'feature',
          baseRef: 'main',
        })
        .then((result) => ({ result, added: calls.filter((argv) => argv.includes('worktree')) }));
    };

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/remotes/origin/feature')
          ? processOutcome({ exitCode: null, timedOut: true })
          : null,
      ),
      { result: { success: false, errors: ['operation_timeout'] }, added: [] },
    );

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/heads/feature') ? processOutcome({ exitCode: 128 }) : null,
      ),
      { result: { success: false, errors: ['git_failed'] }, added: [] },
    );

    assertEquals(
      await worktree(({ argv }) =>
        argv.includes('refs/heads/feature')
          ? processOutcome({ exitCode: null, cancelled: true })
          : null,
      ),
      { result: { success: false, errors: ['operation_cancelled'] }, added: [] },
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a genuinely absent remote HEAD without a base ref is base_ref_unresolved', async () => {
  const { root, primary } = await fixture(manifest('absent-head'));

  try {
    const result = await createGit({
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }).worktree({
      primaryPath: await Deno.realPath(primary),
      workspacePath: join(root, 'feature'),
      branch: 'feature',
      baseRef: '',
    });

    assertEquals(result, { success: false, errors: ['base_ref_unresolved'] });
    await assertRejects(() => Deno.stat(join(root, 'feature')), Deno.errors.NotFound);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
