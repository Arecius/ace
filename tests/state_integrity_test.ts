import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed } from '@/core/operation.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { SourceMaterializer } from '@/workspaces/contracts.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';
import { ManifestSchema, type Project } from '@/projects/schemas.ts';
import { ComposeSchema } from '@/stacks/plan.ts';

Deno.test('registry rejects mismatched installation identities before committing', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const state = createState(root);

  try {
    const result = await state.update(crypto.randomUUID(), (registry) => {
      const { installations } = registry;
      installations[crypto.randomUUID()] = {
        id: crypto.randomUUID(),
        projectId: 'fixture',
        primaryRoot: root,
        primaryManifest: join(root, 'ace.yaml'),
        registeredAt: new Date().toISOString(),
      };

      return succeed(null);
    });

    assertEquals(result, { success: false, errors: ['state_invalid'] });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('journal sequence survives a new state adapter instance', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const operationId = crypto.randomUUID();

  try {
    await createState(root).journal(operationId, 'file', '/owned/file', 'intent');
    await createState(root).journal(operationId, 'file', '/owned/file', 'present');

    const entries = (await Deno.readTextFile(join(root, 'journals', `${operationId}.jsonl`)))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    assertEquals(
      entries.map((entry) => entry.sequence),
      [1, 2],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

type Fixture = {
  project: Project;
  installation: Installation;
  root: string;
};

async function fixture(directory: string, state: State): Promise<Fixture> {
  const root = join(directory, 'primary');

  await Deno.mkdir(root, { recursive: true });
  await Deno.writeTextFile(
    join(root, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: create-fixture }',
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(join(root, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');

  const canonicalRoot = await Deno.realPath(root);

  const installation: Installation = {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: 'create-fixture',
    primaryManifest: join(canonicalRoot, 'ace.yaml'),
    primaryRoot: canonicalRoot,
    registeredAt: '2026-09-22T00:00:00.000Z',
  };

  const registered = await state.update(crypto.randomUUID(), (registry) => {
    Object.assign(registry.installations, { [installation.id]: installation });

    return succeed(null);
  });

  assert(registered.success, JSON.stringify(registered));

  return { project: fixtureProject(canonicalRoot, ['app']), installation, root: canonicalRoot };
}

function fixtureProject(root: string, webRepositories: string[]): Project {
  return {
    manifest: ManifestSchema.parse({
      schemaVersion: 1,
      project: { id: 'create-fixture' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      repositories: { app: { path: 'app' }, extra: { path: 'extra' } },
      services: { web: { repositories: webRepositories } },
    }),
    manifestPath: join(root, 'ace.yaml'),
    root,
    hash: 'fixture-hash',
  };
}

function source({
  loaded,
  failures = {},
}: {
  loaded: (project: Project) => Project;
  failures?: Record<number, string>;
}): SourceMaterializer {
  let calls = 0;

  return {
    materialize({ project, workspace, repositories }) {
      calls += 1;

      const failure = failures[calls];

      if (failure) {
        return Promise.resolve(fail(failure));
      }

      return Promise.resolve(
        succeed({
          project: loaded(project),
          repositories: Object.fromEntries(
            repositories.map((key) => [
              key,
              {
                primaryPath: join(project.root, key),
                workspacePath: join(workspace.root, key),
                branch: 'main',
                baseCommit: '',
              },
            ]),
          ),
          resources: [],
        }),
      );
    },
  };
}

function unchanged(project: Project): Project {
  return project;
}

function requiringExtra(project: Project): Project {
  return fixtureProject(project.root, ['app', 'extra']);
}

function createOperation(state: State, materializer: SourceMaterializer) {
  return createCreate({
    state,
    trace: {
      invocationId: crypto.randomUUID(),
      projectId: null,
      workspaceId: null,
      report: {},
      emit: () => {},
    },
    source: materializer,
    inspectHost: () => Promise.resolve(succeed({ daemonId: 'local', local: true, bindings: [] })),
    normalize: () =>
      Promise.resolve(succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } }))),
    available: () => Promise.resolve(true),
  });
}

type SourceEntry = { sequence: number; outcome: string; target: string; errors: string[] };

async function sourceEntries(directory: string, operationId: string): Promise<SourceEntry[]> {
  const journalPath = join(directory, 'state', 'journals', `${operationId}.jsonl`);

  return (await Deno.readTextFile(journalPath))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((entry: { step: string }) => entry.step === 'source_materialize')
    .map(({ sequence, outcome, target, errors }: SourceEntry) => ({
      sequence,
      outcome,
      target,
      errors,
    }));
}

async function registeredWorkspace(state: State): Promise<Workspace> {
  const registry = await state.read();

  assert(registry.success);

  const [workspace] = Object.values(registry.data.workspaces);

  assert(workspace !== undefined);

  return workspace;
}

Deno.test('journal records intended and completed for both materializeSources sites', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const state = createState(join(directory, 'state'));

  try {
    const { project, installation, root } = await fixture(directory, state);

    const created = await createOperation(state, source({ loaded: requiringExtra })).execute({
      installation,
      project,
      name: 'default',
      root,
    });

    assert(created.success, JSON.stringify(created));
    assertEquals(created.data.state, 'ready');
    assertEquals(Object.keys(created.data.repositories).sort(), ['app', 'extra']);
    assert(created.data.lastOperationId !== null);

    assertEquals(await sourceEntries(directory, created.data.lastOperationId), [
      { sequence: 1, outcome: 'intended', target: root, errors: [] },
      { sequence: 2, outcome: 'completed', target: root, errors: [] },
      { sequence: 3, outcome: 'intended', target: root, errors: [] },
      { sequence: 4, outcome: 'completed', target: root, errors: [] },
    ]);

    const expanded = await createOperation(state, source({ loaded: unchanged })).execute({
      installation,
      project,
      name: 'default',
      root,
      expand: true,
    });

    assert(expanded.success, JSON.stringify(expanded));
    assertEquals(expanded.data.state, 'ready');
    assert(expanded.data.lastOperationId !== null);
    assert(expanded.data.lastOperationId !== created.data.lastOperationId);

    assertEquals(await sourceEntries(directory, expanded.data.lastOperationId), [
      { sequence: 1, outcome: 'intended', target: root, errors: [] },
      { sequence: 2, outcome: 'completed', target: root, errors: [] },
    ]);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test(
  'journal records intended and failed when materializeSources fails at either site',
  async () => {
    await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));

    try {
      const { project, installation, root } = await fixture(directory, state);

      const created = await createOperation(state, source({ loaded: unchanged })).execute({
        installation,
        project,
        name: 'default',
        root,
      });

      assert(created.success, JSON.stringify(created));
      assertEquals(Object.keys(created.data.repositories), ['app']);

      const failedFirst = await createOperation(
        state,
        source({ loaded: unchanged, failures: { 1: 'source_failed' } }),
      ).execute({ installation, project, name: 'default', root, expand: true });

      assertEquals(failedFirst, { success: false, errors: ['source_failed'] });

      const afterFirst = await registeredWorkspace(state);

      assertEquals(afterFirst.state, 'failed');
      assert(afterFirst.lastOperationId !== null);

      assertEquals(await sourceEntries(directory, afterFirst.lastOperationId), [
        { sequence: 1, outcome: 'intended', target: root, errors: [] },
        { sequence: 2, outcome: 'failed', target: root, errors: ['source_failed'] },
      ]);

      const failedSecond = await createOperation(
        state,
        source({ loaded: requiringExtra, failures: { 2: 'source_failed' } }),
      ).execute({ installation, project, name: 'default', root, expand: true });

      assertEquals(failedSecond, { success: false, errors: ['source_failed'] });

      const afterSecond = await registeredWorkspace(state);

      assertEquals(afterSecond.state, 'failed');
      assertEquals(Object.keys(afterSecond.repositories), ['app']);
      assert(afterSecond.lastOperationId !== null);
      assert(afterSecond.lastOperationId !== afterFirst.lastOperationId);

      assertEquals(await sourceEntries(directory, afterSecond.lastOperationId), [
        { sequence: 1, outcome: 'intended', target: root, errors: [] },
        { sequence: 2, outcome: 'completed', target: root, errors: [] },
        { sequence: 3, outcome: 'intended', target: root, errors: [] },
        { sequence: 4, outcome: 'failed', target: root, errors: ['source_failed'] },
      ]);
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);
