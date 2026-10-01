import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { type OperationResult, succeed } from '@/core/operation.ts';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState, type State, type StateOptions } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import type { Arguments } from '@/cli/arguments.ts';
import { runRecover } from '@/cli/recover.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import { createRecover } from '@/workspaces/operations/recover.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

type FakeObject = {
  kind: 'container' | 'volume' | 'network';
  id: string;
  labels: Record<string, string>;
  created: string;
};

type FakeDocker = {
  objects: FakeObject[];
  calls: string[][];
  failVolumeRemoval: Set<string>;
};

const testRoot = '/private/tmp/ace-tests';
const pastInstant = '2026-01-01T00:00:00.000Z';

const manifest = [
  'schemaVersion: 1',
  'project: { id: recover-fixture }',
  'compose: { files: [compose.yaml] }',
  'repositories:',
  '  app: { path: ., baseRef: main }',
  'defaults: { services: [web] }',
  'resources:',
  '  volumes:',
  '    records: { persistent: true }',
  '    cache: { persistent: false, purpose: cache }',
  'ports:',
  '  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 20000 }',
  'tasks:',
  '  reset: { service: web, argv: [reset], effect: destructive }',
  '',
].join('\n');

function outcome(exitCode: number, stdout = '', stderr = ''): OperationResult<ProcessOutcome> {
  return succeed({
    exitCode,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr,
    truncated: false,
  });
}

function inspection(object: FakeObject): Record<string, unknown> {
  if (object.kind === 'container') {
    return {
      Id: object.id,
      Name: `/${object.id}`,
      Created: object.created,
      Config: { Labels: object.labels },
      State: { Status: 'running', ExitCode: 0 },
    };
  }

  if (object.kind === 'volume') {
    return { Name: object.id, CreatedAt: object.created, Labels: object.labels };
  }

  return { Id: object.id, Name: object.id, Created: object.created, Labels: object.labels };
}

function kindOf(argv: string[]): FakeObject['kind'] {
  return argv[0] === 'volume' || argv[0] === 'network' ? argv[0] : 'container';
}

// The Compose subcommand after the shared -f/--project-* prefix.
function composeVerb(argv: string[]): string[] {
  let index = 1;

  while (index < argv.length && argv[index].startsWith('-')) {
    index += 2;
  }

  return argv.slice(index);
}

// The normalized model publishes the reserved port the way the generated variables render it.
const model = {
  services: {
    web: {
      image: 'x',
      ports: [{ target: 80, published: '20000', host_ip: '127.0.0.1', protocol: 'tcp' }],
    },
  },
  volumes: {
    records: { name: 'recover-fixture-feature-abcd1234_records' },
    cache: { name: 'recover-fixture-feature-abcd1234_cache' },
  },
};

// Only the Docker process boundary is faked; git subprocesses run for real.
function runner(fake: FakeDocker): ProcessRunner {
  const real = createProcessRunner();

  return {
    run(request: ProcessRequest) {
      if (request.executable !== 'docker') {
        return real.run(request);
      }

      const { argv } = request;
      fake.calls.push(argv);

      if (argv[0] === 'compose') {
        const verb = composeVerb(argv);

        return Promise.resolve(
          verb[0] === 'config' ? outcome(0, JSON.stringify(model)) : outcome(0),
        );
      }

      const find = (kind: FakeObject['kind'], id: string) =>
        fake.objects.find((object) => object.kind === kind && object.id === id);

      if (argv.includes('ls') || argv[0] === 'ps') {
        const label = argv[argv.indexOf('--filter') + 1].replace(/^label=/, '');
        const [key, value] = label.split('=');
        const kind = kindOf(argv);

        const ids = fake.objects
          .filter((object) => object.kind === kind && object.labels[key] === value)
          .map((object) => object.id);

        return Promise.resolve(outcome(0, ids.map((id) => `${id}\n`).join('')));
      }

      if (argv.includes('inspect')) {
        const object = find(argv[0] as FakeObject['kind'], argv[2]);

        return Promise.resolve(
          object
            ? outcome(0, JSON.stringify([inspection(object)]))
            : outcome(1, '', `Error: No such object: ${argv[2]}`),
        );
      }

      if (argv[0] === 'rm' || argv[1] === 'rm') {
        const kind = kindOf(argv);
        const id = argv[argv.length - 1];

        if (kind === 'volume' && fake.failVolumeRemoval.has(id)) {
          return Promise.resolve(
            outcome(1, '', `Error response from daemon: remove ${id}: volume is in use`),
          );
        }

        const index = fake.objects.findIndex((object) => object.kind === kind && object.id === id);

        if (index >= 0) {
          fake.objects.splice(index, 1);
        }

        return Promise.resolve(outcome(0, `${id}\n`));
      }

      return Promise.resolve(outcome(1, '', 'unsupported fake docker call'));
    },
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await new Deno.Command('git', { args, cwd }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }

  return new TextDecoder().decode(result.stdout).trim();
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

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

type Fixture = {
  directory: string;
  primary: string;
  root: string;
  baseCommit: string;
  state: State;
  installation: Installation;
  project: Project;
  workspace: Workspace;
  operationId: string;
  fake: FakeDocker;
  owned: Record<string, string>;
};

// A registered project with a crashed operation's pointer; windows add their own side effects.
async function fixture(workspaceState: Workspace['state'], options?: StateOptions) {
  await Deno.mkdir(testRoot, { recursive: true });

  const directory = await Deno.realPath(
    await Deno.makeTempDir({ dir: testRoot, prefix: 'p5-recover-' }),
  );

  const primary = join(directory, 'primary');
  await Deno.mkdir(primary);
  await Deno.writeTextFile(join(primary, 'ace.yaml'), manifest);
  await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services:\n  web:\n    image: x\n');
  await Deno.writeTextFile(join(primary, 'tracked.txt'), 'original\n');
  await git(primary, ['init', '--initial-branch=main']);
  await git(primary, ['config', 'user.email', 'fixture@example.test']);
  await git(primary, ['config', 'user.name', 'Fixture']);
  await git(primary, ['add', '.']);
  await git(primary, ['commit', '-m', 'fixture']);
  const baseCommit = await git(primary, ['rev-parse', 'HEAD']);

  const loaded = await loadProject(join(primary, 'ace.yaml'));
  assert(loaded.success, loaded.success ? '' : loaded.errors.join(','));

  const stateDirectory = join(directory, 'state');
  await Deno.mkdir(stateDirectory, { recursive: true });
  const state = createState(stateDirectory, options);

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'recover-fixture',
    primaryManifest: join(primary, 'ace.yaml'),
    primaryRoot: primary,
    registeredAt: pastInstant,
  };

  const operationId = crypto.randomUUID();
  const root = join(directory, 'feature');

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'feature',
    root,
    composeProject: 'recover-fixture-feature-abcd1234',
    selectedServices: ['web'],
    profiles: [],
    repositories: {},
    definitionHash: loaded.data.hash,
    state: workspaceState,
    resources: [],
    activeOperationId: operationId,
    lastOperationId: workspaceState === 'creating' ? null : 'earlier-operation',
  };

  const owned = {
    'dev.ace.managed': 'true',
    'dev.ace.project': 'recover-fixture',
    'dev.ace.installation': installation.id,
    'dev.ace.workspace': workspace.id,
  };

  const context: Fixture = {
    directory,
    primary,
    root,
    baseCommit,
    state,
    installation,
    project: loaded.data,
    workspace,
    operationId,
    fake: { objects: [], calls: [], failVolumeRemoval: new Set() },
    owned,
  };

  await writeRegistry(context);

  return context;
}

async function writeRegistry(context: Fixture): Promise<void> {
  const written: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [context.installation.id]: context.installation },
    workspaces: { [context.workspace.id]: context.workspace },
    reservations: [
      {
        daemonId: 'local',
        host: '127.0.0.1',
        port: 20000,
        protocol: 'tcp',
        workspaceId: context.workspace.id,
        key: 'web',
      },
    ],
  };

  await Deno.writeTextFile(
    join(context.state.directory, 'registry.json'),
    `${JSON.stringify(written)}\n`,
  );
}

async function registry(context: Fixture): Promise<Registry> {
  return JSON.parse(await Deno.readTextFile(join(context.state.directory, 'registry.json')));
}

async function journal(context: Fixture, entries: [string, string, string][]): Promise<void> {
  for (const [step, target, result] of entries) {
    await context.state.journal(context.operationId, step, target, result);
  }
}

async function lastOutcome(state: State, operationId: string, step: string): Promise<string> {
  const replayed = await state.replay(operationId);
  assert(replayed.success);

  return replayed.data.filter((record) => record.step === step).at(-1)?.outcome ?? '';
}

function recover(context: Fixture, recoverTrace = trace()) {
  return createRecover({
    state: context.state,
    trace: recoverTrace,
    runner: runner(context.fake),
    signal: new AbortController().signal,
  });
}

function input(
  context: Fixture,
  flags: { resume?: boolean; rollback?: boolean; allowDestructive?: boolean } = {},
) {
  return {
    installation: context.installation,
    project: context.project,
    name: 'feature',
    resume: flags.resume ?? false,
    rollback: flags.rollback ?? false,
    allowDestructive: flags.allowDestructive ?? false,
  };
}

async function cleanup(context: Fixture): Promise<void> {
  await Deno.remove(context.directory, { recursive: true });
}

// ── crash after port reservation (create) ────────────────────────────

async function reservationWindow(): Promise<Fixture> {
  const context = await fixture('creating');
  await journal(context, [['source_materialize', context.root, 'intended']]);

  return context;
}

Deno.test('recover reports a create that crashed after port reservation', async () => {
  const context = await reservationWindow();

  try {
    const before = await Deno.readTextFile(join(context.state.directory, 'registry.json'));
    const result = await recover(context).execute(input(context));

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data, {
      workspaceId: context.workspace.id,
      operationId: context.operationId,
      steps: [
        {
          step: 'source_materialize',
          target: context.root,
          outcome: 'intended',
          observed: 'absent',
          action: 'none',
        },
      ],
      docker: [],
      overrides: [],
      removed: [],
      workspaceState: 'creating',
    });

    // Reporting never mutates the registry.
    assertEquals(await Deno.readTextFile(join(context.state.directory, 'registry.json')), before);
  } finally {
    await cleanup(context);
  }
});

Deno.test(
  'recover --resume after port reservation keeps reservations and fails the workspace',
  async () => {
    const context = await reservationWindow();

    try {
      const result = await recover(context).execute(input(context, { resume: true }));

      // A resume that leaves the workspace failed is partial state, not success.
      assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);

      const after = await registry(context);
      const workspace = after.workspaces[context.workspace.id];

      assertEquals(
        [workspace.state, workspace.activeOperationId, workspace.lastOperationId],
        ['failed', context.operationId, null],
      );

      assertEquals(after.reservations.length, 1);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test('recover --rollback after port reservation unregisters and releases ports', async () => {
  const context = await reservationWindow();

  try {
    const result = await recover(context).execute(input(context, { rollback: true }));

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.removed, []);
    assertEquals(result.data.workspaceState, 'unregistered');

    const after = await registry(context);
    assertEquals([after.workspaces, after.reservations], [{}, []]);
    assertEquals(
      await lastOutcome(context.state, context.operationId, 'source_materialize'),
      'rolled_back',
    );
  } finally {
    await cleanup(context);
  }
});

// ── crash after worktree creation (create) ───────────────────────────

async function worktreeWindow(options?: StateOptions): Promise<Fixture> {
  const context = await fixture('creating', options);

  await journal(context, [
    ['source_materialize', context.root, 'intended'],
    ['worktree_add', context.root, 'intent'],
  ]);

  await git(context.primary, ['worktree', 'add', '-b', 'feature', context.root, 'main']);
  // The crash lands after Git acted and completion was journaled, before the registry update.
  await journal(context, [['worktree_add', context.root, 'completed']]);

  return context;
}

// A task whose process died with its secret-bearing override still on disk.
async function orphanedOverride(context: Fixture): Promise<string> {
  const taskOperation = crypto.randomUUID();

  const path = join(
    context.state.directory,
    'overrides',
    `${taskOperation}.${crypto.randomUUID()}.json`,
  );

  await context.state.journal(taskOperation, 'environment_override', path, 'planned');
  await Deno.mkdir(join(context.state.directory, 'overrides'), { recursive: true });
  await Deno.writeTextFile(path, '{"services":{"web":{"environment":{"TOKEN":"secret"}}}}\n');
  await context.state.journal(taskOperation, 'environment_override', path, 'written');

  return path;
}

Deno.test('recover reports a worktree created before the registry recorded it', async () => {
  const context = await worktreeWindow();

  try {
    const override = await orphanedOverride(context);
    const result = await recover(context).execute(input(context));

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.steps, [
      {
        step: 'source_materialize',
        target: context.root,
        outcome: 'intended',
        observed: 'present',
        action: 'none',
      },
      {
        step: 'worktree_add',
        target: context.root,
        outcome: 'completed',
        observed: 'present',
        action: 'none',
      },
    ]);

    assertEquals(result.data.overrides, [
      {
        step: 'environment_override',
        target: override,
        outcome: 'written',
        observed: 'present',
        action: 'none',
      },
    ]);

    assert(await exists(override));
  } finally {
    await cleanup(context);
  }
});

Deno.test('recover --resume reconciles the created worktree into the registry', async () => {
  const context = await worktreeWindow();

  try {
    const result = await recover(context).execute(input(context, { resume: true }));

    // Reconciliation is saved even though the failed workspace reports cleanup_incomplete.
    assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);

    const workspace = (await registry(context)).workspaces[context.workspace.id];

    assertEquals(workspace.resources, [
      {
        kind: 'worktree',
        id: context.root,
        ownership: 'workspace',
        persistent: false,
        createdByOperation: context.operationId,
        state: 'present',
      },
    ]);

    assertEquals(workspace.repositories, {
      app: {
        primaryPath: context.primary,
        workspacePath: context.root,
        branch: 'feature',
        baseCommit: context.baseCommit,
      },
    });

    assertEquals([workspace.state, workspace.activeOperationId], ['failed', context.operationId]);
  } finally {
    await cleanup(context);
  }
});

Deno.test(
  'recover --rollback takes over a dead owner lock, removes the worktree and preserves source',
  async () => {
    const context = await worktreeWindow({
      lockConfig: { lockWaitMs: 2000, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
      processProbe: () => Promise.resolve('absent'),
    });

    try {
      const override = await orphanedOverride(context);
      const key = await workspaceCreationLockKey(context.installation.id, 'feature');
      const lock = join(context.state.directory, 'locks', key);
      await Deno.mkdir(lock, { recursive: true });
      await Deno.writeTextFile(
        join(lock, 'owner.json'),
        JSON.stringify({
          host: Deno.hostname(),
          pid: 999_999,
          processStart: null,
          operationId: context.operationId,
          token: crypto.randomUUID(),
          acquiredAt: pastInstant,
          heartbeatAt: pastInstant,
        }),
      );

      const result = await recover(context).execute(input(context, { rollback: true }));

      assert(result.success, JSON.stringify(result));
      assertEquals(result.data.removed, [{ kind: 'worktree', id: context.root }]);
      assertEquals(
        result.data.steps.map(({ step, action }) => [step, action]),
        [
          ['source_materialize', 'none'],
          ['worktree_add', 'removed'],
        ],
      );

      assertEquals(
        result.data.overrides.map(({ action }) => action),
        ['removed'],
      );

      assertEquals(result.data.workspaceState, 'unregistered');

      assertEquals(
        [await exists(context.root), await exists(override), await exists(lock)],
        [false, false, false],
      );

      assertEquals(await git(context.primary, ['branch', '--list', 'feature']), 'feature');
      assertEquals(await Deno.readTextFile(join(context.primary, 'tracked.txt')), 'original\n');

      const after = await registry(context);
      assertEquals([after.workspaces, after.reservations], [{}, []]);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test('recover refuses to mutate while the lock owner is alive', async () => {
  const context = await worktreeWindow({
    lockConfig: { lockWaitMs: 150, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('alive'),
  });

  try {
    const key = await workspaceCreationLockKey(context.installation.id, 'feature');
    const lock = join(context.state.directory, 'locks', key);
    await Deno.mkdir(lock, { recursive: true });
    await Deno.writeTextFile(
      join(lock, 'owner.json'),
      JSON.stringify({
        host: Deno.hostname(),
        pid: 999_999,
        processStart: null,
        operationId: context.operationId,
        token: crypto.randomUUID(),
        acquiredAt: pastInstant,
        heartbeatAt: pastInstant,
      }),
    );

    const result = await recover(context).execute(input(context, { rollback: true }));

    assertEquals(result.success ? [] : result.errors, ['operation_busy']);
    assert(await exists(context.root));
  } finally {
    await cleanup(context);
  }
});

// ── crash after Docker creation (up, and up right after create) ──────

// A ready workspace always holds its own checkout of the definition; replays load it.
async function checkoutStandIn(context: Fixture): Promise<void> {
  await Deno.mkdir(context.root, { recursive: true });

  for (const name of ['ace.yaml', 'compose.yaml']) {
    await Deno.copyFile(join(context.primary, name), join(context.root, name));
  }
}

async function dockerWindow(createdWorktree: boolean): Promise<Fixture> {
  const context = await fixture('ready');

  if (createdWorktree) {
    await git(context.primary, ['worktree', 'add', '-b', 'feature', context.root, 'main']);

    context.workspace = {
      ...context.workspace,
      lastOperationId: 'create-operation',
      repositories: {
        app: {
          primaryPath: context.primary,
          workspacePath: context.root,
          branch: 'feature',
          baseCommit: context.baseCommit,
        },
      },
      resources: [
        {
          kind: 'worktree',
          id: context.root,
          ownership: 'workspace',
          persistent: false,
          createdByOperation: 'create-operation',
          state: 'present',
        },
      ],
    };

    await writeRegistry(context);
  }

  await journal(context, [
    ['verify_definition', context.project.manifestPath, 'completed'],
    ['start', 'web', 'intent'],
  ]);

  const now = new Date().toISOString();
  const { owned } = context;

  context.fake.objects.push(
    { kind: 'container', id: 'c-web', labels: owned, created: now },
    { kind: 'network', id: 'n-default', labels: owned, created: now },
    {
      kind: 'volume',
      id: 'recover-fixture-feature-abcd1234_cache',
      labels: { ...owned, 'com.docker.compose.volume': 'cache' },
      created: now,
    },
    // Data from an earlier up: owned, but not created by the crashed operation.
    {
      kind: 'volume',
      id: 'recover-fixture-feature-abcd1234_records',
      labels: { ...owned, 'com.docker.compose.volume': 'records' },
      created: pastInstant,
    },
    // Claims this workspace but another installation: never provably owned.
    {
      kind: 'container',
      id: 'c-foreign',
      labels: { ...owned, 'dev.ace.installation': crypto.randomUUID() },
      created: now,
    },
    { kind: 'volume', id: 'unrelated', labels: {}, created: now },
  );

  return context;
}

const createdByUp = [
  { kind: 'container', id: 'c-web' },
  { kind: 'network', id: 'n-default' },
  { kind: 'volume', id: 'recover-fixture-feature-abcd1234_cache' },
];

function remaining(fake: FakeDocker): string[] {
  return fake.objects.map((object) => object.id);
}

for (const createdWorktree of [false, true]) {
  const label = createdWorktree ? 'up after create' : 'up';

  Deno.test(`recover reports Docker objects the crashed ${label} created`, async () => {
    const context = await dockerWindow(createdWorktree);

    try {
      const result = await recover(context).execute(input(context));

      assert(result.success, JSON.stringify(result));
      assertEquals(result.data.steps, [
        { step: 'start', target: 'web', outcome: 'intent', observed: 'present', action: 'none' },
      ]);

      assertEquals(result.data.docker, createdByUp);
      assertEquals(result.data.workspaceState, 'ready');
      assert(!context.fake.calls.some((argv) => argv[0] === 'compose' || argv.includes('rm')));
    } finally {
      await cleanup(context);
    }
  });

  Deno.test(`recover --resume replays the idempotent start of the crashed ${label}`, async () => {
    const context = await dockerWindow(createdWorktree);

    if (!createdWorktree) {
      await checkoutStandIn(context);
    }

    try {
      const result = await recover(context).execute(input(context, { resume: true }));

      assert(result.success, JSON.stringify(result));
      assertEquals(
        result.data.steps.map(({ step, action }) => [step, action]),
        [['start', 'replayed']],
      );

      const composed = context.fake.calls
        .filter((argv) => argv[0] === 'compose')
        .map((argv) => composeVerb(argv));

      assertEquals(composed.at(-1), ['up', '-d', 'web']);
      assertEquals(await lastOutcome(context.state, context.operationId, 'start'), 'completed');

      const workspace = (await registry(context)).workspaces[context.workspace.id];

      assertEquals(
        [workspace.state, workspace.activeOperationId, workspace.lastOperationId],
        ['ready', null, context.operationId],
      );

      assertEquals(remaining(context.fake).length, 6);
    } finally {
      await cleanup(context);
    }
  });

  Deno.test(`recover --rollback removes only what the crashed ${label} created`, async () => {
    const context = await dockerWindow(createdWorktree);

    try {
      const result = await recover(context).execute(input(context, { rollback: true }));

      assert(result.success, JSON.stringify(result));
      assertEquals(result.data.removed, createdByUp);
      assertEquals(remaining(context.fake), [
        'recover-fixture-feature-abcd1234_records',
        'c-foreign',
        'unrelated',
      ]);

      const after = await registry(context);
      const workspace = after.workspaces[context.workspace.id];

      assertEquals(
        [workspace.state, workspace.activeOperationId, workspace.lastOperationId],
        ['ready', null, context.operationId],
      );

      assertEquals(workspace.resources, context.workspace.resources);
      assertEquals(after.reservations.length, 1);
      assertEquals(await exists(context.root), createdWorktree);
    } finally {
      await cleanup(context);
    }
  });
}

// ── incomplete rollback, then a retry ───────────────────────────────

// Compose renders relative bind sources against --project-directory, so replaying the crashed
// start against the primary checkout instead of the workspace resolves them outside the
// workspace root. Live repro: SIGKILL after `compose up`, then `ace recover --resume`.
Deno.test('recover --resume replays Compose against the workspace checkout', async () => {
  const context = await dockerWindow(true);

  try {
    const base = runner(context.fake);

    const bindRunner: ProcessRunner = {
      run(request) {
        const { argv } = request;

        if (request.executable === 'docker' && argv[0] === 'compose') {
          const directory = argv[argv.indexOf('--project-directory') + 1];

          if (composeVerb(argv)[0] === 'config') {
            context.fake.calls.push(argv);

            const bound = {
              ...model,
              services: {
                web: {
                  ...model.services.web,
                  volumes: [{ type: 'bind', source: directory, target: '/app' }],
                },
              },
            };

            return Promise.resolve(outcome(0, JSON.stringify(bound)));
          }
        }

        return base.run(request);
      },
    };

    const result = await createRecover({
      state: context.state,
      trace: trace(),
      runner: bindRunner,
      signal: new AbortController().signal,
    }).execute(input(context, { resume: true }));

    assert(result.success, JSON.stringify(result));

    const up = context.fake.calls.find(
      (argv) => argv[0] === 'compose' && composeVerb(argv)[0] === 'up',
    );

    assertEquals(up?.[up.indexOf('--project-directory') + 1], context.root);
  } finally {
    await cleanup(context);
  }
});

Deno.test(
  'recover --rollback returns cleanup_incomplete with the residual, then a retry completes',
  async () => {
    const context = await dockerWindow(false);
    const cache = 'recover-fixture-feature-abcd1234_cache';

    try {
      context.fake.failVolumeRemoval.add(cache);
      const failedTrace = trace();

      const failed = await recover(context, failedTrace).execute(
        input(context, { rollback: true }),
      );

      assertEquals(failed.success ? [] : failed.errors, ['cleanup_incomplete']);
      assertEquals(failedTrace.report.residual, [{ kind: 'volume', id: cache }]);

      const retained = (await registry(context)).workspaces[context.workspace.id];

      assertEquals(retained.activeOperationId, context.operationId);
      assertEquals(retained.resources, [
        {
          kind: 'volume',
          id: cache,
          ownership: 'workspace',
          persistent: false,
          createdByOperation: context.operationId,
          state: 'present',
        },
      ]);

      assertEquals(remaining(context.fake), [
        cache,
        'recover-fixture-feature-abcd1234_records',
        'c-foreign',
        'unrelated',
      ]);

      context.fake.failVolumeRemoval.clear();
      const retried = await recover(context).execute(input(context, { rollback: true }));

      assert(retried.success, JSON.stringify(retried));
      assertEquals(retried.data.removed, [{ kind: 'volume', id: cache }]);

      const workspace = (await registry(context)).workspaces[context.workspace.id];

      assertEquals(
        [workspace.state, workspace.activeOperationId, workspace.resources],
        ['ready', null, []],
      );

      assertEquals(remaining(context.fake), [
        'recover-fixture-feature-abcd1234_records',
        'c-foreign',
        'unrelated',
      ]);
    } finally {
      await cleanup(context);
    }
  },
);

// ── destructive task replay ──────────────────────────────────────────

function cliInput(workspace?: string): Arguments {
  return {
    command: ['recover'],
    forwarded: [],
    workspace,
    services: [],
    branches: {},
    profiles: [],
    offline: false,
    print: false,
    follow: false,
    json: true,
    quiet: false,
    help: false,
  };
}

async function taskWindow(): Promise<Fixture> {
  const context = await fixture('ready');
  await checkoutStandIn(context);
  await journal(context, [['task', 'reset', 'intent']]);

  return context;
}

function handler(
  context: Fixture,
  args: Arguments,
  flags: { resume: boolean; rollback: boolean; allowDestructive: boolean },
) {
  return runRecover({
    input: args,
    installation: context.installation,
    state: context.state,
    trace: trace(),
    runner: runner(context.fake),
    signal: new AbortController().signal,
    ...flags,
  });
}

Deno.test(
  'recover --resume refuses destructive task replay without --allow-destructive',
  async () => {
    const context = await taskWindow();

    try {
      const before = await Deno.readTextFile(join(context.state.directory, 'registry.json'));

      const result = await handler(context, cliInput('feature'), {
        resume: true,
        rollback: false,
        allowDestructive: false,
      });

      assertEquals(result.success ? [] : result.errors, ['data_deletion_not_authorized']);
      assertEquals(context.fake.calls, []);
      assertEquals(await Deno.readTextFile(join(context.state.directory, 'registry.json')), before);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover --resume --allow-destructive replays the task for an explicit workspace',
  async () => {
    const context = await taskWindow();

    try {
      const result = await handler(context, cliInput('feature'), {
        resume: true,
        rollback: false,
        allowDestructive: true,
      });

      assert(result.success, JSON.stringify(result));
      assertEquals((result.data as { steps: unknown[] }).steps, [
        {
          step: 'task',
          target: 'reset',
          outcome: 'intent',
          observed: 'unknown',
          action: 'replayed',
        },
      ]);

      const runs = context.fake.calls
        .filter((argv) => argv[0] === 'compose')
        .map((argv) => composeVerb(argv))
        .filter((verb) => verb[0] === 'run');

      assertEquals(runs.length, 1);
      assertEquals(runs[0].at(-1), 'reset');

      const workspace = (await registry(context)).workspaces[context.workspace.id];
      assertEquals(workspace.activeOperationId, null);
    } finally {
      await cleanup(context);
    }
  },
);

// The primary marks `reset` read-only while the workspace's own checkout marks it destructive:
// replay runs the checkout's task, so the checkout's definition must decide authorization.
async function divergentTaskWindow(): Promise<Fixture> {
  const context = await taskWindow();
  const manifestFile = join(context.primary, 'ace.yaml');
  const text = await Deno.readTextFile(manifestFile);
  const relaxed = text.replace('effect: destructive', 'effect: read-only');

  assert(relaxed !== text);
  await Deno.writeTextFile(manifestFile, relaxed);

  return context;
}

Deno.test(
  'recover --resume refuses a task the workspace checkout marks destructive when the primary does not',
  async () => {
    const context = await divergentTaskWindow();

    try {
      const before = await Deno.readTextFile(join(context.state.directory, 'registry.json'));

      const result = await handler(context, cliInput('feature'), {
        resume: true,
        rollback: false,
        allowDestructive: false,
      });

      assertEquals(result.success ? [] : result.errors, ['data_deletion_not_authorized']);
      assertEquals(context.fake.calls, []);
      assertEquals(await Deno.readTextFile(join(context.state.directory, 'registry.json')), before);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover --resume --allow-destructive replays the checkout task the primary marks read-only',
  async () => {
    const context = await divergentTaskWindow();

    try {
      const result = await handler(context, cliInput('feature'), {
        resume: true,
        rollback: false,
        allowDestructive: true,
      });

      assert(result.success, JSON.stringify(result));

      const runs = context.fake.calls
        .filter((argv) => argv[0] === 'compose')
        .map((argv) => composeVerb(argv))
        .filter((verb) => verb[0] === 'run');

      assertEquals(runs.length, 1);
      assertEquals(runs[0].at(-1), 'reset');
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test('recover needs an explicit workspace and one mode', async () => {
  const context = await taskWindow();

  try {
    const implicit = await handler(context, cliInput(), {
      resume: true,
      rollback: false,
      allowDestructive: true,
    });

    const both = await handler(context, cliInput('feature'), {
      resume: true,
      rollback: true,
      allowDestructive: false,
    });

    assertEquals(
      [implicit.success ? [] : implicit.errors, both.success ? [] : both.errors],
      [['arguments_invalid'], ['arguments_invalid']],
    );

    assertEquals(context.fake.calls, []);
  } finally {
    await cleanup(context);
  }
});

// ── Bug 1: rollback of crashed create with persistent volumes ────────

// Crash after worktree creation but before Docker: the operation created a persistent volume
// (records) that should NOT be deleted without --allow-destructive.
async function createWithPersistentVolume(): Promise<Fixture> {
  const context = await fixture('creating');

  // Simulate a crash after worktree creation + Docker up that created persistent volumes.
  await git(context.primary, ['worktree', 'add', '-b', 'feature', context.root, 'main']);

  const now = new Date().toISOString();
  const { owned } = context;

  // Add persistent volume (records) and cache created by the crashed operation.
  context.fake.objects.push(
    { kind: 'container', id: 'c-web', labels: owned, created: now },
    { kind: 'network', id: 'n-default', labels: owned, created: now },
    {
      kind: 'volume',
      id: 'recover-fixture-feature-abcd1234_records',
      labels: { ...owned, 'com.docker.compose.volume': 'records' },
      created: now,
    },
    {
      kind: 'volume',
      id: 'recover-fixture-feature-abcd1234_cache',
      labels: { ...owned, 'com.docker.compose.volume': 'cache' },
      created: now,
    },
  );

  // Update workspace to reflect the worktree + resources from the crashed create.
  context.workspace = {
    ...context.workspace,
    state: 'creating',
    repositories: {
      app: {
        primaryPath: context.primary,
        workspacePath: context.root,
        branch: 'feature',
        baseCommit: context.baseCommit,
      },
    },
    resources: [
      {
        kind: 'worktree',
        id: context.root,
        ownership: 'workspace',
        persistent: false,
        createdByOperation: context.operationId,
        state: 'present',
      },
      {
        kind: 'volume',
        id: 'recover-fixture-feature-abcd1234_records',
        ownership: 'workspace',
        persistent: true,
        createdByOperation: context.operationId,
        state: 'present',
      },
    ],
  };

  await writeRegistry(context);
  await journal(context, [
    ['source_materialize', context.root, 'completed'],
    ['worktree_add', context.root, 'completed'],
    ['start', 'web', 'intent'],
  ]);

  return context;
}

Deno.test(
  'recover --rollback of a crashed create with persistent volumes refuses without --allow-destructive',
  async () => {
    const context = await createWithPersistentVolume();

    try {
      const beforeRegistry = await registry(context);
      const beforeObjects = remaining(context.fake).slice();

      // Rollback without --allow-destructive should refuse immediately.
      const result = await recover(context).execute(input(context, { rollback: true }));

      assertEquals(result.success ? [] : result.errors, ['data_deletion_not_authorized']);

      // No Docker calls should have been made (no journal, no mutation).
      assertEquals(
        context.fake.calls.filter((a) => a[0] === 'rm' || (a[1] && a[1].includes('rm'))),
        [],
      );

      // Registry unchanged: workspace still has activeOperationId, resources, reservations.
      const after = await registry(context);

      assertEquals(after.workspaces[context.workspace.id].activeOperationId, context.operationId);
      assertEquals(
        after.workspaces[context.workspace.id].resources.length,
        beforeRegistry.workspaces[context.workspace.id].resources.length,
      );

      assertEquals(after.reservations.length, 1);

      // All Docker objects still present (volume data preserved).
      assertEquals(remaining(context.fake), beforeObjects);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover --rollback of a crashed create with --allow-destructive cleans only exact owned inventory',
  async () => {
    const context = await createWithPersistentVolume();

    try {
      // Rollback with --allow-destructive should succeed and clean only owned objects.
      const result = await recover(context).execute(
        input(context, { rollback: true, allowDestructive: true }),
      );

      assert(result.success, JSON.stringify(result));

      // Should have removed the owned Docker objects (container, network, volumes).
      const { removed } = result.data;

      // container + network + records + cache + the worktree the crashed create added
      assertEquals(removed.length, 5);
      const removedIds = new Set(removed.map((r) => r.id));

      assert(removedIds.has('c-web'));
      assert(removedIds.has('n-default'));
      assert(removedIds.has('recover-fixture-feature-abcd1234_records'));
      assert(removedIds.has('recover-fixture-feature-abcd1234_cache'));
      assert(removedIds.has(context.root));

      // Workspace should be unregistered (fresh = no lastOperationId).
      assertEquals(result.data.workspaceState, 'unregistered');

      const after = await registry(context);
      assertEquals(after.workspaces, {});
      assertEquals(after.reservations.length, 0);

      // No residual volumes remain (all owned were cleaned).
      assertEquals(remaining(context.fake), []);
    } finally {
      await cleanup(context);
    }
  },
);

// ── Bug 2: --resume after interrupted create returns cleanup_incomplete when failed ────────

Deno.test(
  'recover --resume of a crashed create returns cleanup_incomplete when workspace remains failed',
  async () => {
    const context = await reservationWindow();

    try {
      // Resume without Docker: workspace state becomes 'failed' via settledState.
      const result = await recover(context).execute(input(context, { resume: true }));

      // Should NOT return success; should return cleanup_incomplete (exit 6).
      assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);

      // activeOperationId should be preserved for retry or rollback.
      const after = await registry(context);
      const workspace = after.workspaces[context.workspace.id];

      assertEquals(workspace.activeOperationId, context.operationId);
      assertEquals(workspace.state, 'failed');

      // Reservations preserved for retry.
      assertEquals(after.reservations.length, 1);

      // Steps should show the incomplete state (only present when success).
      if (result.success) {
        assertEquals(
          result.data.steps.map(({ step, action }) => [step, action]),
          [['source_materialize', 'skipped']],
        );
      }
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover --resume of a crashed create with worktree returns cleanup_incomplete when failed',
  async () => {
    const context = await worktreeWindow();

    try {
      // Resume: the worktree is reconciled but workspace state becomes 'failed'.
      const result = await recover(context).execute(input(context, { resume: true }));

      // Should NOT return success; should return cleanup_incomplete (exit 6).
      assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);

      // activeOperationId should be preserved for retry or rollback.
      const after = await registry(context);
      const workspace = after.workspaces[context.workspace.id];

      assertEquals(workspace.activeOperationId, context.operationId);
      assertEquals(workspace.state, 'failed');

      // Reservations preserved for retry.
      assertEquals(after.reservations.length, 1);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover --resume of a crashed create with worktree and --allow-destructive returns cleanup_incomplete',
  async () => {
    const context = await worktreeWindow();

    try {
      // Resume with --allow-destructive: still cleanup_incomplete because workspace is failed.
      const result = await recover(context).execute(
        input(context, { resume: true, allowDestructive: true }),
      );

      assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);

      const after = await registry(context);
      const workspace = after.workspaces[context.workspace.id];

      assertEquals(workspace.activeOperationId, context.operationId);
      assertEquals(workspace.state, 'failed');
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover CLI --resume of a crashed create returns exit code 6 (cleanup_incomplete)',
  async () => {
    const context = await reservationWindow();

    try {
      const result = await handler(context, cliInput('feature'), {
        resume: true,
        rollback: false,
        allowDestructive: false,
      });

      assertEquals(result.success ? [] : result.errors, ['cleanup_incomplete']);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover CLI --rollback of a crashed create with persistent volumes returns exit code 2',
  async () => {
    const context = await createWithPersistentVolume();

    try {
      const result = await handler(context, cliInput('feature'), {
        resume: false,
        rollback: true,
        allowDestructive: false,
      });

      assertEquals(result.success ? [] : result.errors, ['data_deletion_not_authorized']);
    } finally {
      await cleanup(context);
    }
  },
);

Deno.test(
  'recover CLI --rollback of a crashed create with --allow-destructive returns exit code 0',
  async () => {
    const context = await createWithPersistentVolume();

    try {
      const result = await handler(context, cliInput('feature'), {
        resume: false,
        rollback: true,
        allowDestructive: true,
      });

      assert(result.success, JSON.stringify(result));
    } finally {
      await cleanup(context);
    }
  },
);
