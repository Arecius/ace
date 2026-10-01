import { assert, assertEquals, assertMatch } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { createState } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { validateTaskEffects } from '@/tasks/validation.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';

const drizzleRoot = join(
  dirname(dirname(fromFileUrl(import.meta.url))),
  'fixtures',
  'deno-drizzle',
);

const fileSecret = 'file-secret-$(whoami)-4471';
const inlineSecret = 'inline-secret-9902';
const userDollar = `${'{USER}$$x'}`;

const manifestYaml = `schemaVersion: 1
project:
  id: task-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [app]
resources:
  volumes:
    data:
      purpose: development
tasks:
  validate:
    service: app
    argv: [deno, task, validate]
    effect: read-only
  check:
    service: app
    dependsOn: [validate]
    argv: [deno, task, check]
    effect: read-only
  prepare:
    service: app
    requires: [db]
    dependsOn: [validate]
    argv: [deno, task, prepare]
    effect: writes-data
    affectedVolumes: [data]
  test:
    service: app
    requires: [db]
    dependsOn: [prepare, check]
    argv: [deno, task, test]
    targetedArgv: [deno, test]
    forwardArgs: append
    environmentFiles: [task.env]
    environment:
      INLINE_TOKEN: ${inlineSecret}
    timeoutSeconds: 30
    effect: writes-data
    affectedVolumes: [data]
  console:
    service: app
    mode: exec
    argv: [deno, task, console]
    effect: read-only
  reset:
    service: db
    argv: [reset]
    effect: destructive
    affectedVolumes: [data]
  dollar-test:
    service: app
    argv: [echo, done]
    effect: read-only
    environment:
      DOLLAR_TEST: lit$HOME${userDollar}
`;

const composeYaml = `services:
  app:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    environment:
      BASE: base
    depends_on: [db]
  db:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    volumes:
      - data:/data
volumes:
  data: {}
`;

type FakeContainer = {
  service: string;
  status: string;
  labels: Record<string, string>;
};

type World = {
  containers: Record<string, FakeContainer>;
  onRun?: (tail: string[]) => ProcessOutcome | null;
  onExec?: (tail: string[]) => ProcessOutcome | null;
  onRemove?: (id: string) => ProcessOutcome | null;
  onConfig?: (environment: Record<string, string>) => Record<string, string>;
};

function outcome(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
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

async function loadDrizzle(): Promise<Manifest> {
  const loaded = await loadProject(join(drizzleRoot, 'ace.yaml'));
  assert(loaded.success, `drizzle manifest must load: ${JSON.stringify(loaded)}`);

  return structuredClone(loaded.data.manifest);
}

async function fixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p4-tasks-${name}-` });
  const projectRoot = join(root, 'project');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });

  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);
  await Deno.writeTextFile(join(projectRoot, 'task.env'), `API_SECRET='${fileSecret}'\n`);

  const loaded = await loadProject(manifestPath);
  assert(loaded.success, `fixture manifest must load: ${JSON.stringify(loaded)}`);
  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'task-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const composeProject = 'ace-task-fixture-default-abcd1234';

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'default',
    root: projectRoot,
    composeProject,
    selectedServices: ['app'],
    profiles: [],
    repositories: {},
    definitionHash: project.hash,
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };

  const registry: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [installation.id]: installation },
    workspaces: { [workspace.id]: workspace },
    reservations: [],
  };

  await Deno.writeTextFile(join(stateDirectory, 'registry.json'), JSON.stringify(registry));

  const ownership = {
    'dev.ace.managed': 'true',
    'dev.ace.installation': installation.id,
    'dev.ace.workspace': workspace.id,
    'dev.ace.project': 'task-fixture',
  };

  return { root, stateDirectory, project, workspace, ownership, composeProject };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function composeModel(composeProject: string, environment: Record<string, string> = {}) {
  return {
    services: {
      app: {
        image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
        environment: { BASE: 'base', ...environment },
        depends_on: { db: { condition: 'service_started' } },
      },
      db: {
        image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
        volumes: [{ type: 'volume', source: 'data', target: '/data' }],
      },
    },
    volumes: { data: { name: `${composeProject}_data` } },
    networks: { default: { name: `${composeProject}_default` } },
  };
}

const composeValueOptions = new Set([
  '-f',
  '--env-file',
  '--project-directory',
  '--project-name',
  '--profile',
]);

function composeTail(argv: string[]): string[] {
  let index = 1;

  while (index < argv.length && composeValueOptions.has(argv[index])) {
    index += 2;
  }

  return argv.slice(index);
}

function overridePath(argv: string[]): string | null {
  return argv.find((value) => value.includes('/overrides/')) ?? null;
}

// Renders what Compose would resolve from the override file: `$$` is a literal `$`.
async function resolvedOverride(path: string): Promise<Record<string, string>> {
  const content = JSON.parse(await Deno.readTextFile(path)) as {
    services: Record<string, { environment: Record<string, string> }>;
  };

  return Object.fromEntries(
    Object.entries(content.services.app?.environment ?? {}).map(([key, value]) => [
      key,
      value.replaceAll('$$', '$'),
    ]),
  );
}

function harness(fx: Fixture, world: World) {
  const controller = new AbortController();
  const requests: ProcessRequest[] = [];
  const configOutputs: string[] = [];
  const events: Record<string, unknown>[] = [];
  const output: string[] = [];
  const report: Record<string, unknown> = {};

  async function respond(request: ProcessRequest): Promise<ProcessOutcome> {
    const { argv } = request;

    if (argv[0] === 'compose') {
      const tail = composeTail(argv);
      const override = overridePath(argv);

      if (tail[0] === 'config') {
        const resolved = override ? await resolvedOverride(override) : {};
        const environment = override && world.onConfig ? world.onConfig(resolved) : resolved;
        const stdout = JSON.stringify(composeModel(fx.composeProject, environment));

        if (override) {
          configOutputs.push(stdout);
        }

        return outcome({ stdout });
      }

      if (tail[0] === 'run') {
        return world.onRun?.(tail) ?? outcome();
      }

      if (tail[0] === 'exec') {
        return world.onExec?.(tail) ?? outcome();
      }

      return outcome();
    }

    if (argv[0] === 'ps') {
      return outcome({ stdout: `${Object.keys(world.containers).join('\n')}\n` });
    }

    if (argv[0] === 'rm') {
      const id = argv[argv.length - 1];

      return world.onRemove?.(id) ?? outcome({ stdout: `${id}\n` });
    }

    if (argv[0] === 'container' && argv[1] === 'inspect') {
      const container = world.containers[argv[2]];

      if (!container) {
        return outcome({ exitCode: 1, stderr: `Error: No such object: ${argv[2]}` });
      }

      return outcome({
        stdout: JSON.stringify([
          {
            Id: argv[2],
            Name: `/${fx.composeProject}-${container.service}-run-1`,
            Config: {
              Labels: { ...container.labels, 'com.docker.compose.service': container.service },
            },
            State: { Status: container.status, ExitCode: 0 },
          },
        ]),
      });
    }

    return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
  }

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      return succeed(await respond(request));
    },
  };

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: 'task-fixture',
    workspaceId: fx.workspace.id,
    report,
    emit: (event) => events.push(event),
    output: (text) => output.push(text),
  };

  const { signal } = controller;
  const state = createState(fx.stateDirectory);
  const compose = createCompose({ runner, signal, stateDirectory: fx.stateDirectory, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const cleanupDocker = createDocker({ runner, signal: new AbortController().signal });

  return {
    controller,
    requests,
    configOutputs,
    events,
    output,
    report,
    trace,
    state,
    Run: createRun({ state, compose, inspection, cleanupDocker, trace, signal }),
  };
}

type Harness = ReturnType<typeof harness>;

function composeTails(requests: ProcessRequest[]): string[][] {
  return requests
    .filter((request) => request.argv[0] === 'compose')
    .map((request) => composeTail(request.argv));
}

function runCommands(requests: ProcessRequest[]): string[][] {
  return composeTails(requests)
    .filter((tail) => tail[0] === 'run')
    .map((tail) => tail.slice(tail.indexOf('app') + 1));
}

async function journalRecords(fx: Fixture, operationId: string) {
  const replayed = await createState(fx.stateDirectory).replay(operationId);
  assert(replayed.success);

  return replayed.data;
}

async function persistedWorkspace(fx: Fixture): Promise<Workspace> {
  const registry = JSON.parse(
    await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')),
  ) as Registry;

  return registry.workspaces[fx.workspace.id];
}

async function overrideFiles(fx: Fixture): Promise<string[]> {
  const names: string[] = [];

  try {
    for await (const entry of Deno.readDir(join(fx.stateDirectory, 'overrides'))) {
      names.push(entry.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  return names;
}

function taskContainer(fx: Fixture, operationId: string): FakeContainer {
  return {
    service: 'app',
    status: 'running',
    labels: { ...fx.ownership, 'dev.ace.operation': operationId },
  };
}

function runTail(operationId: string, ...command: string[]): string[] {
  return [
    'run',
    '--rm',
    '--no-deps',
    '-T',
    '--label',
    `dev.ace.operation=${operationId}`,
    'app',
  ].concat(command);
}

function removals(requests: ProcessRequest[]): string[][] {
  return requests.filter((request) => request.argv[0] === 'rm').map((request) => request.argv);
}

function execute(harnessed: Harness, fx: Fixture, task: string, forwarded: string[] = []) {
  return harnessed.Run.execute({
    project: fx.project,
    workspace: fx.workspace,
    task,
    forwarded,
  });
}

// ── validation against the real deno-drizzle manifest ──────────────

const unknownFreshness = { dataDeletion: false, freshness: 'unknown' } as const;

Deno.test('validateTaskEffects accepts every deno-drizzle task as declared', async () => {
  const manifest = await loadDrizzle();

  assertEquals(validateTaskEffects(manifest, 'migrate', unknownFreshness), []);
  assertEquals(validateTaskEffects(manifest, 'seed', unknownFreshness), []);
  assertEquals(validateTaskEffects(manifest, 'test', unknownFreshness), []);
});

Deno.test(
  'validateTaskEffects rejects affected volumes the manifest does not declare',
  async () => {
    const manifest = await loadDrizzle();
    manifest.tasks.seed.affectedVolumes = ['database', 'scratch'];

    assertEquals(validateTaskEffects(manifest, 'seed', unknownFreshness), ['volume_unknown']);
  },
);

Deno.test('writes-test-data may only affect volumes with purpose test', async () => {
  const manifest = await loadDrizzle();
  manifest.tasks.test.affectedVolumes = ['test-database', 'database'];

  assertEquals(validateTaskEffects(manifest, 'test', unknownFreshness), ['test_resource_unsafe']);
});

Deno.test('a dependency with an invalid effect fails the dependent task', async () => {
  const manifest = await loadDrizzle();
  manifest.tasks.migrate.affectedVolumes = ['nowhere'];

  assertEquals(validateTaskEffects(manifest, 'seed', unknownFreshness), ['volume_unknown']);
});

Deno.test('unknown freshness never authorizes a destructive reset', async () => {
  const manifest = await loadDrizzle();
  manifest.tasks.seed.effect = 'destructive';

  assertEquals(validateTaskEffects(manifest, 'seed', unknownFreshness), [
    'data_deletion_not_authorized',
  ]);

  assertEquals(
    validateTaskEffects(manifest, 'seed', { dataDeletion: false, freshness: 'initialized' }),
    ['data_deletion_not_authorized'],
  );

  assertEquals(
    validateTaskEffects(manifest, 'seed', { dataDeletion: false, freshness: 'fresh' }),
    [],
  );

  assertEquals(
    validateTaskEffects(manifest, 'seed', { dataDeletion: true, freshness: 'unknown' }),
    [],
  );
});

Deno.test('Tasks.Run rejects an unauthorized reset before any Docker call', async () => {
  const fx = await fixture('reset');
  const harnessed = harness(fx, { containers: {} });

  const result = await execute(harnessed, fx, 'reset');

  assertEquals(result, { success: false, errors: ['data_deletion_not_authorized'] });
  assertEquals(harnessed.requests.length, 0);
});

Deno.test('Tasks.Run rejects forwarded arguments the task does not enable', async () => {
  const fx = await fixture('forward');
  const harnessed = harness(fx, { containers: {} });

  const result = await execute(harnessed, fx, 'prepare', ['--extra']);

  assertEquals(result, { success: false, errors: ['task_arguments_not_allowed'] });
  assertEquals(harnessed.requests.length, 0);
});

// ── run ────────────────────────────────────────────────────────────

Deno.test(
  'Tasks.Run runs a diamond once each, dependency first, with literal argv and no ports',
  async () => {
    const fx = await fixture('diamond');
    const harnessed = harness(fx, { containers: {} });
    const before = await persistedWorkspace(fx);

    const result = await execute(harnessed, fx, 'test', [
      'one two',
      '--flag=three',
      '$(touch sentinel)',
    ]);

    assertEquals(result, {
      success: true,
      errors: [],
      data: { task: 'test', completed: ['validate', 'check', 'prepare', 'test'] },
    });

    const operationId = harnessed.trace.invocationId;

    assertEquals(composeTails(harnessed.requests), [
      ['config', '--format', 'json'],
      ['config', '--format', 'json'],
      ['up', '-d', '--wait', 'db'],
      runTail(operationId, 'deno', 'task', 'validate'),
      runTail(operationId, 'deno', 'task', 'check'),
      runTail(operationId, 'deno', 'task', 'prepare'),
      ['config', '--format', 'json'],
      runTail(operationId, 'deno', 'test', 'one two', '--flag=three', '$(touch sentinel)'),
    ]);

    for (const request of harnessed.requests) {
      assertEquals(request.executable, 'docker');
      assert(!request.argv.includes('--service-ports'), request.argv.join(' '));
    }

    assertEquals(harnessed.report.completed, ['validate', 'check', 'prepare', 'test']);
    assertEquals(harnessed.report.halted, []);
    assertEquals(harnessed.report.cleanupComplete, true);
    assertEquals((await persistedWorkspace(fx)).selectedServices, before.selectedServices);
    assertEquals(await overrideFiles(fx), []);
  },
);

Deno.test(
  'Tasks.Run verifies the override through compose config without leaking the secret',
  async () => {
    const fx = await fixture('secret');
    const harnessed = harness(fx, { containers: {} });

    const result = await execute(harnessed, fx, 'test');

    assertEquals(result.success, true);

    const configRequests = harnessed.requests.filter((request) => overridePath(request.argv));

    assertEquals(
      configRequests.map((request) => composeTail(request.argv)[0]),
      ['config', 'run'],
    );

    const [config, run] = configRequests;

    assertEquals(overridePath(config.argv), overridePath(run.argv));
    assertMatch(overridePath(config.argv)!, /\/state\/overrides\/[^/]+\.json$/);

    assertEquals(harnessed.configOutputs.length, 1);
    assert(harnessed.configOutputs[0].includes(fileSecret), 'fake config must render the secret');
    assert(harnessed.configOutputs[0].includes(inlineSecret), 'fake config must render inline');

    const records = await journalRecords(fx, harnessed.trace.invocationId);

    const captured = JSON.stringify({
      requests: harnessed.requests.map(({ argv, env }) => ({ argv, env })),
      events: harnessed.events,
      output: harnessed.output,
      report: harnessed.report,
      result,
      records,
    });

    assert(!captured.includes(fileSecret), 'file secret leaked');
    assert(!captured.includes(inlineSecret), 'inline secret leaked');
    assertEquals(await overrideFiles(fx), []);
  },
);

Deno.test('Tasks.Run refuses to run a task when the resolved environment differs', async () => {
  const fx = await fixture('mismatch');

  const harnessed = harness(fx, {
    containers: {},
    onConfig: (environment) => ({ ...environment, INLINE_TOKEN: 'something-else' }),
  });

  const result = await execute(harnessed, fx, 'validate');
  const mismatched = await execute(harnessed, fx, 'test');

  assertEquals(result.success, true);
  assertEquals(mismatched, { success: false, errors: ['environment_mismatch'] });
  assertEquals(runCommands(harnessed.requests).at(-1), ['deno', 'task', 'prepare']);
  assert(!JSON.stringify(harnessed.output).includes(inlineSecret), 'inline secret leaked');
  assertEquals(await overrideFiles(fx), []);
});

Deno.test('Tasks.Run halts dependents when a dependency exits 7', async () => {
  const fx = await fixture('halt');

  const harnessed = harness(fx, {
    containers: {},
    onRun: (tail) => (tail.includes('prepare') ? outcome({ exitCode: 7 }) : null),
  });

  const result = await execute(harnessed, fx, 'test');

  assertEquals(result, { success: false, errors: ['task_failed'] });
  assertEquals(runCommands(harnessed.requests), [
    ['deno', 'task', 'validate'],
    ['deno', 'task', 'check'],
    ['deno', 'task', 'prepare'],
  ]);

  assertEquals(harnessed.report.childExitCode, 7);
  assertEquals(harnessed.report.completed, ['validate', 'check']);
  assertEquals(harnessed.report.halted, ['test']);
  assertEquals(harnessed.report.cleanupComplete, true);
  assertEquals(removals(harnessed.requests), []);
});

Deno.test('Tasks.Run removes only its owned container when the task times out', async () => {
  const fx = await fixture('timeout');
  const world: World = { containers: {} };
  const harnessed = harness(fx, world);
  const operationId = harnessed.trace.invocationId;

  world.containers = {
    'cid-task': taskContainer(fx, operationId),
    'cid-foreign': {
      service: 'app',
      status: 'running',
      labels: {
        ...fx.ownership,
        'dev.ace.workspace': crypto.randomUUID(),
        'dev.ace.operation': operationId,
      },
    },
  };

  world.onRun = () => outcome({ exitCode: null, signal: 'SIGTERM', timedOut: true });

  const result = await execute(harnessed, fx, 'validate');

  assertEquals(result, { success: false, errors: ['operation_timeout'] });
  assertEquals(removals(harnessed.requests), [['rm', '--force', 'cid-task']]);

  assertEquals(
    harnessed.requests.filter((request) => request.argv[0] === 'ps').map((request) => request.argv),
    [['ps', '--all', '--quiet', '--filter', `label=dev.ace.operation=${operationId}`]],
  );

  assertEquals(harnessed.report.removedContainers, ['cid-task']);
  assertEquals(harnessed.report.cleanupComplete, true);

  const records = await journalRecords(fx, operationId);

  assertEquals(
    records
      .filter((record) => record.step === 'task_container')
      .map(({ target, outcome: recorded }) => [target, recorded]),
    [['cid-task', 'removed']],
  );
});

Deno.test(
  'Tasks.Run cleans up the owned container after cancellation and never succeeds',
  async () => {
    const fx = await fixture('cancel');
    const world: World = { containers: {} };
    const harnessed = harness(fx, world);
    const operationId = harnessed.trace.invocationId;

    world.containers = { 'cid-task': taskContainer(fx, operationId) };

    world.onRun = () => {
      harnessed.controller.abort();

      return outcome({ exitCode: null, signal: 'SIGTERM', cancelled: true });
    };

    const result = await execute(harnessed, fx, 'test');

    assertEquals(result, { success: false, errors: ['operation_cancelled'] });
    assertEquals(runCommands(harnessed.requests), [['deno', 'task', 'validate']]);
    assertEquals(removals(harnessed.requests), [['rm', '--force', 'cid-task']]);
    assertEquals(harnessed.report.halted, ['check', 'prepare', 'test']);
  },
);

Deno.test('Tasks.Run reports cleanup_incomplete when the owned container survives', async () => {
  const fx = await fixture('cleanup');
  const world: World = { containers: {} };
  const harnessed = harness(fx, world);

  world.containers = { 'cid-task': taskContainer(fx, harnessed.trace.invocationId) };
  world.onRun = () => outcome({ exitCode: null, signal: 'SIGTERM', timedOut: true });
  world.onRemove = () => outcome({ exitCode: 1, stderr: 'removal of container is in progress' });

  const result = await execute(harnessed, fx, 'validate');

  assertEquals(result, { success: false, errors: ['operation_timeout', 'cleanup_incomplete'] });
  assertEquals(harnessed.report.cleanupComplete, false);
  assertEquals(harnessed.report.removedContainers, []);
});

Deno.test('Tasks.Run maps an override cleanup failure to cleanup_incomplete', async () => {
  const fx = await fixture('override-cleanup');

  const harnessed = harness(fx, {
    containers: {},
    onRun: (tail) => {
      // Only the test task carries environment, so only its run has an override directory.
      if (tail.includes('test')) {
        Deno.chmodSync(join(fx.stateDirectory, 'overrides'), 0o500);
      }

      return null;
    },
  });

  try {
    const result = await execute(harnessed, fx, 'test');

    assertEquals(result, { success: false, errors: ['cleanup_incomplete'] });
    assertEquals(harnessed.report.cleanupComplete, false);
    assertEquals(harnessed.report.cleanupErrors, ['override_cleanup_failed']);
  } finally {
    await Deno.chmod(join(fx.stateDirectory, 'overrides'), 0o700).catch(() => {});
  }
});

// ── exec ───────────────────────────────────────────────────────────

Deno.test('Tasks.Exec requires a running target', async () => {
  const fx = await fixture('exec-stopped');

  const harnessed = harness(fx, {
    containers: { 'cid-app': { service: 'app', status: 'exited', labels: {} } },
  });

  const result = await execute(harnessed, fx, 'console');

  assertEquals(result, { success: false, errors: ['target_not_running'] });
  assertEquals(
    composeTails(harnessed.requests).filter((tail) => tail[0] === 'exec'),
    [],
  );
});

Deno.test('Tasks.Exec runs argv in the running target and reports its limitation', async () => {
  const fx = await fixture('exec');
  const world: World = { containers: {} };
  const harnessed = harness(fx, world);

  world.containers = { 'cid-app': { service: 'app', status: 'running', labels: fx.ownership } };

  const executed = await execute(harnessed, fx, 'console');

  assertEquals(executed.success, true);
  assertEquals(
    composeTails(harnessed.requests).filter((tail) => tail[0] === 'exec'),
    [['exec', '-T', 'app', 'deno', 'task', 'console']],
  );

  world.onExec = () => outcome({ exitCode: null, signal: 'SIGTERM', timedOut: true });

  const timedOut = await execute(harnessed, fx, 'console');

  assertEquals(timedOut, { success: false, errors: ['operation_timeout'] });
  assertEquals(harnessed.report.limitations, ['exec_descendants_not_terminated']);
  assertEquals(removals(harnessed.requests), []);
});

// ── dollar-sign escaping in resolvedAs (src/tasks/operations/run.ts:136) ──

Deno.test(
  'Tasks.Run proceeds when a task env value containing `$` is rendered with `$$` escaping',
  async () => {
    const fx = await fixture('dollar-escape');

    // What `docker compose config` renders: every `$` becomes `$$`.
    const rendered = `lit$$HOME${'{USER}$$$$x'}`;

    const harnessed = harness(fx, {
      containers: {},
      onConfig: (environment) => ({ ...environment, DOLLAR_TEST: rendered }),
    });

    const result = await execute(harnessed, fx, 'dollar-test');

    assertEquals(result.success, true);
  },
);
