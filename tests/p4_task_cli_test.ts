import { assert, assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { exitCode, renderEnvelope } from '@/cli/output.ts';
import { fail, succeed } from '@/core/operation.ts';
import {
  createProcessRunner,
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import type { Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const sourceRoot = dirname(dirname(fromFileUrl(import.meta.url)));
const composeProject = 'ace-task-cli-default-abcd1234';

const manifestYaml = `schemaVersion: 1
project:
  id: task-cli-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [app]
startup:
  tasks: [migrate]
resources:
  volumes:
    data:
      purpose: development
tasks:
  migrate:
    service: app
    requires: [db]
    argv: [migrate]
    effect: idempotent-bootstrap
    affectedVolumes: [data]
  seed:
    service: app
    requires: [db]
    dependsOn: [migrate]
    argv: [seed]
    effect: writes-data
    affectedVolumes: [data]
  fails:
    service: app
    argv: [fail]
    effect: read-only
  test:
    service: app
    argv: [deno, task, test]
    targetedArgv: [deno, test]
    forwardArgs: append
    effect: read-only
`;

const composeYaml = `services:
  app:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    depends_on: [db]
  db:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    volumes:
      - data:/data
volumes:
  data: {}
`;

const composeModel = {
  services: {
    app: {
      image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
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

type FakeContainer = { service: string; status: string; labels: Record<string, string> };

type World = {
  containers: Record<string, FakeContainer>;
  onRun?: (tail: string[]) => ProcessOutcome | null;
  onExec?: (tail: string[]) => ProcessOutcome | null;
  onRemove?: (id: string) => ProcessOutcome | null;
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

// Registers the manifest through the CLI, then records a default workspace the way workspace
// creation would, so task and exec commands resolve a real workspace without Docker.
async function fixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p4-task-cli-${name}-` });
  const projectRoot = join(root, 'project');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  return { root, projectRoot, stateDirectory, manifestPath };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function provisionDefault(fx: Fixture, installationId: string): Promise<Workspace> {
  const registryPath = join(fx.stateDirectory, 'registry.json');
  const registry = JSON.parse(await Deno.readTextFile(registryPath)) as Registry;
  const installation = registry.installations[installationId];

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId,
    name: 'default',
    root: installation.primaryRoot,
    composeProject,
    selectedServices: ['app'],
    profiles: [],
    repositories: {},
    definitionHash: '',
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };

  registry.workspaces[workspace.id] = workspace;
  await Deno.writeTextFile(registryPath, JSON.stringify(registry));

  return workspace;
}

function ownership(installationId: string, workspaceId: string) {
  return {
    'dev.ace.managed': 'true',
    'dev.ace.installation': installationId,
    'dev.ace.workspace': workspaceId,
    'dev.ace.project': 'task-cli-fixture',
  };
}

function fakeRunner(world: World) {
  const requests: ProcessRequest[] = [];

  function respond(request: ProcessRequest): ProcessOutcome {
    const { argv } = request;

    if (argv[0] === 'compose') {
      const tail = composeTail(argv);

      if (tail[0] === 'config') {
        const projectIndex = argv.indexOf('--project-name');
        const project = projectIndex >= 0 ? argv[projectIndex + 1] : composeProject;

        const model = {
          ...composeModel,
          volumes: { data: { name: `${project}_data` } },
          networks: { default: { name: `${project}_default` } },
        };

        return outcome({ stdout: JSON.stringify(model) });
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
      const filter = argv[argv.length - 1].replace(/^label=/, '');
      const [key, value] = filter.split('=');

      const ids = Object.entries(world.containers)
        .filter(([, container]) =>
          key === 'com.docker.compose.project'
            ? value === composeProject || value.startsWith(`${composeProject}-`)
            : container.labels[key] === value,
        )
        .map(([id]) => id);

      return outcome({ stdout: ids.map((id) => `${id}\n`).join('') });
    }

    if (argv[0] === 'rm') {
      const id = argv[argv.length - 1];

      return world.onRemove?.(id) ?? outcome({ stdout: `${id}\n` });
    }

    if (argv[1] === 'inspect') {
      const container = argv[0] === 'container' ? world.containers[argv[2]] : undefined;

      if (!container) {
        return outcome({ exitCode: 1, stderr: `Error: No such object: ${argv[2]}` });
      }

      return outcome({
        stdout: JSON.stringify([
          {
            Id: argv[2],
            Name: `/${composeProject}-${container.service}-1`,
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
    run(request) {
      requests.push(request);

      // Like the real runner, a request made on an aborted signal ends cancelled.
      if (request.signal.aborted) {
        return Promise.resolve(succeed(outcome({ exitCode: null, cancelled: true })));
      }

      return Promise.resolve(succeed(respond(request)));
    },
  };

  return { runner, requests };
}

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

async function cli(fx: Fixture, world: World) {
  const { runner, requests } = fakeRunner(world);
  const stdout: string[] = [];
  const stderr: string[] = [];

  const invoke = (args: string[], signal?: AbortSignal) =>
    runCli({
      args,
      signal,
      cwd: fx.projectRoot,
      environment: {},
      stateDirectory: fx.stateDirectory,
      runner,
      stdout: (output) => {
        stdout.push(output);
      },
      stderr: (output) => {
        stderr.push(output);
      },
    });

  assertEquals(await invoke(['project', 'register', fx.manifestPath, '--json']), 0);
  const installationId = JSON.parse(stdout.pop()!).result.data.installationId as string;
  const workspace = await provisionDefault(fx, installationId);
  stderr.length = 0;

  return { invoke, stdout, stderr, requests, installationId, workspace };
}

function singleEnvelope(stdout: string[]) {
  assertEquals(stdout.length, 1);
  const lines = stdout[0].trimEnd().split('\n');
  assertEquals(lines.length, 1);

  return JSON.parse(lines[0]);
}

Deno.test('task run maps child exit 7 to task_failed and Ace exit 5 in one envelope', async () => {
  const fx = await fixture('failed');

  try {
    const world: World = { containers: {}, onRun: () => outcome({ exitCode: 7 }) };
    const session = await cli(fx, world);

    const code = await session.invoke(['task', 'fails', '--json']);

    assertEquals(code, 5);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.operation, 'Tasks.Run');
    assertEquals(envelope.result, { success: false, errors: ['task_failed'] });
    assertEquals(envelope.report.childExitCode, 7);
    assertEquals(envelope.workspace, 'default');
    assertEquals(runCommands(session.requests), [['fail']]);
    assert(session.stderr.length > 0, 'progress events go to stderr');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('task run forwards literal argv after -- only to append tasks', async () => {
  const fx = await fixture('argv');

  try {
    const session = await cli(fx, { containers: {} });
    const literal = ['--filter', 'a b', '--json', '$(whoami)', '7', '-w', 'other'];

    assertEquals(await session.invoke(['task', 'test', '--json', '--', ...literal]), 0);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.operation, 'Tasks.Run');
    assertEquals(envelope.result.data, { task: 'test', completed: ['test'] });
    assertEquals(runCommands(session.requests), [['deno', 'test', ...literal]]);

    session.stdout.length = 0;
    assertEquals(await session.invoke(['task', 'fails', '--json', '--', 'x']), 2);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['task_arguments_not_allowed']);

    session.stdout.length = 0;
    assertEquals(await session.invoke(['task', 'missing', '--json']), 2);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['task_unknown']);
    assertEquals(runCommands(session.requests), [['deno', 'test', ...literal]]);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('task run exits 6 when the timed-out task container cannot be removed', async () => {
  const fx = await fixture('cleanup');

  try {
    // Filled once the workspace exists; the fake task container carries its ownership.
    const owner: Record<string, string> = {};

    const world: World = {
      containers: {},
      onRun: (tail) => {
        const label = tail[tail.indexOf('--label') + 1];
        const operationId = label.slice('dev.ace.operation='.length);

        world.containers['task-container'] = {
          service: 'app',
          status: 'running',
          labels: { ...owner, 'dev.ace.operation': operationId },
        };

        return outcome({ exitCode: null, timedOut: true });
      },
      onRemove: () => outcome({ exitCode: 1, stderr: 'removal refused' }),
    };

    const session = await cli(fx, world);
    Object.assign(owner, ownership(session.installationId, session.workspace.id));

    assertEquals(await session.invoke(['task', 'fails', '--json']), 6);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.result.errors, ['operation_timeout', 'cleanup_incomplete']);
    assertEquals(envelope.report.cleanupComplete, false);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('cleanup failures map to exit 6 ahead of the primary failure', () => {
  assertEquals(exitCode(fail('override_cleanup_failed')), 6);
  assertEquals(exitCode(fail('task_failed', 'cleanup_incomplete')), 6);
  assertEquals(exitCode(fail('operation_cancelled', 'cleanup_incomplete')), 6);
  assertEquals(exitCode(fail('task_failed')), 5);
});

Deno.test('exec runs literal argv in the running owned service', async () => {
  const fx = await fixture('exec');

  try {
    const world: World = { containers: {} };
    const session = await cli(fx, world);

    session.stdout.length = 0;
    assertEquals(await session.invoke(['exec', 'app', '--json', '--', 'sh', '-c', 'x']), 3);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['target_not_running']);

    world.containers['app-container'] = {
      service: 'app',
      status: 'running',
      labels: {
        ...ownership(session.installationId, session.workspace.id),
        'com.docker.compose.project': composeProject,
      },
    };

    const literal = ['sh', '-c', 'echo "$HOME"', '--quiet', '7'];
    session.stdout.length = 0;
    assertEquals(await session.invoke(['exec', 'app', '--json', '--', ...literal]), 0);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.operation, 'Tasks.Exec');
    assertEquals(envelope.result.success, true);

    const execs = composeTails(session.requests).filter((tail) => tail[0] === 'exec');
    assertEquals(execs, [['exec', '-T', 'app', ...literal]]);

    world.onExec = () => outcome({ exitCode: 7 });
    session.stdout.length = 0;
    assertEquals(await session.invoke(['exec', 'app', '--json', '--', 'false']), 5);
    assertEquals(singleEnvelope(session.stdout).report.childExitCode, 7);

    session.stdout.length = 0;
    assertEquals(await session.invoke(['exec', 'app', '--json']), 2);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['arguments_invalid']);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('stack up runs the idempotent-bootstrap startup task but never seed', async () => {
  const fx = await fixture('startup');

  try {
    const world: World = { containers: {} };
    const session = await cli(fx, world);
    const labels = ownership(session.installationId, session.workspace.id);

    for (const service of ['app', 'db']) {
      world.containers[`${service}-container`] = { service, status: 'running', labels };
    }

    assertEquals(await session.invoke(['stack', 'up', '--json']), 0);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.operation, 'Stacks.Up');
    assertEquals(runCommands(session.requests), [['migrate']]);

    const tails = composeTails(session.requests).map((tail) => tail.join(' '));
    const migrate = tails.findIndex((tail) => tail.startsWith('run ') && tail.endsWith(' migrate'));
    const start = tails.indexOf('up -d app');
    assert(migrate >= 0 && start > migrate, `migrate runs before app starts: ${tails}`);

    const registry = JSON.parse(
      await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')),
    ) as Registry;

    assertEquals(registry.workspaces[session.workspace.id].selectedServices, ['app']);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test('stack up stops before starting services when the startup task fails', async () => {
  const fx = await fixture('startup-failed');

  try {
    const world: World = { containers: {}, onRun: () => outcome({ exitCode: 7 }) };
    const session = await cli(fx, world);

    assertEquals(await session.invoke(['stack', 'up', '--json']), 5);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['task_failed']);
    assertEquals(
      composeTails(session.requests).some((tail) => tail.join(' ') === 'up -d app'),
      false,
    );
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

Deno.test(
  'cancelling stack up during a startup task removes the owned task container',
  async () => {
    const fx = await fixture('startup-cancel');

    try {
      const controller = new AbortController();
      // Filled once the workspace exists; the fake task container carries its ownership.
      const owner: Record<string, string> = {};

      const world: World = {
        containers: {},
        onRun: (tail) => {
          const label = tail[tail.indexOf('--label') + 1];

          world.containers['startup-container'] = {
            service: 'app',
            status: 'running',
            labels: { ...owner, 'dev.ace.operation': label.slice('dev.ace.operation='.length) },
          };

          controller.abort();

          return outcome({ exitCode: null, cancelled: true });
        },
      };

      const session = await cli(fx, world);
      Object.assign(owner, ownership(session.installationId, session.workspace.id));

      assertEquals(await session.invoke(['stack', 'up', '--json'], controller.signal), 130);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.result.errors, ['operation_cancelled']);
      assertEquals(envelope.report.removedContainers, ['startup-container']);
      assertEquals(envelope.report.cleanupComplete, true);

      const removed = session.requests.filter((request) => request.argv[0] === 'rm');
      assertEquals(
        removed.map((request) => request.argv),
        [['rm', '--force', 'startup-container']],
      );
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('every task, environment and stack error id has CLI prose', () => {
  const ids = [
    'arguments_invalid',
    'base_ref_unresolved',
    'branch_in_use',
    'branch_invalid',
    'command_unavailable',
    'compose_failed',
    'compose_output_invalid',
    'compose_unavailable',
    'container_missing',
    'data_deletion_not_authorized',
    'definition_changed',
    'definition_path_invalid',
    'docker_inspect_failed',
    'docker_output_invalid',
    'dotenv_malformed',
    'endpoint_unavailable',
    'endpoint_unknown',
    'endpoint_invalid',
    'environment_file_missing',
    'environment_invalid',
    'environment_mismatch',
    'exec_environment_unsupported',
    'external_resource_mutation',
    'foreign_resource_conflict:container:ace-web-1',
    'git_failed',
    'internal_error',
    'interactive_json_not_allowed',
    'manifest_invalid',
    'operation_busy',
    'operation_cancelled',
    'operation_timeout',
    'override_cleanup_failed',
    'override_write_failed',
    'permission_required',
    'port_conflict',
    'port_invalid',
    'project_ambiguous',
    'project_not_found',
    'project_not_registered',
    'project_required',
    'readiness_timeout',
    'readiness_unhealthy',
    'remote_workspace_unsupported',
    'repository_path_invalid',
    'repository_unknown',
    'resource_ownership_unknown',
    'resource_scope_invalid',
    'service_unknown',
    'source_missing',
    'source_path_invalid',
    'startup_service_invalid',
    'startup_task_unsafe',
    'state_invalid',
    'task_arguments_not_allowed',
    'task_failed',
    'task_repository_ambiguous',
    'task_repository_invalid',
    'task_environment_path_invalid',
    'target_not_running',
    'test_resource_unsafe',
    'volume_missing',
    'volume_unknown',
    'workspace_exists',
    'workspace_failed',
    'workspace_mode_unsupported',
    'workspace_not_found',
    'workspace_root_invalid',
  ];

  const fallback = 'Check the project definition and selected operation.';

  for (const id of ids) {
    const rendered = renderEnvelope(
      {
        schemaVersion: 1,
        invocationId: 'invocation',
        projectId: null,
        installationId: null,
        workspace: null,
        operation: 'Tasks.Run',
        result: fail(id),
        report: {},
      },
      false,
    );

    assert(rendered.startsWith(`${id}: `), rendered);
    assert(!rendered.includes(fallback), `${id} has no prose`);
  }
});

Deno.test('public CLI streams child output to stderr and prints one envelope', async () => {
  const fx = await fixture('subprocess');
  const runner = createProcessRunner();
  const bin = join(fx.root, 'bin');
  const modelPath = join(fx.root, 'model.json');

  try {
    await Deno.mkdir(bin);
    await Deno.writeTextFile(modelPath, JSON.stringify(composeModel));

    // Fake Docker: renders the model for `compose config` and fails the task child with exit 7.
    await Deno.writeTextFile(
      join(bin, 'docker'),
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  case "$arg" in',
        `    config) /bin/cat '${modelPath}'; exit 0 ;;`,
        '    run) echo child-stdout-marker; echo child-stderr-marker >&2; exit 7 ;;',
        '  esac',
        'done',
        'exit 0',
        '',
      ].join('\n'),
    );

    await Deno.chmod(join(bin, 'docker'), 0o755);

    const cacheInfo = await runner.run({
      executable: Deno.execPath(),
      argv: ['info', '--json', '--no-config'],
      cwd: fx.root,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal: new AbortController().signal,
    });

    assert(cacheInfo.success && cacheInfo.data.exitCode === 0);
    const { denoDir: dependencyCache } = JSON.parse(cacheInfo.data.stdout);

    const execute = (args: string[]) =>
      runner.run({
        executable: Deno.execPath(),
        argv: [
          'run',
          '--no-prompt',
          '--allow-read',
          '--allow-env',
          '--allow-sys=hostname',
          '--allow-run=docker',
          `--allow-write=${fx.root}`,
          join(sourceRoot, 'src', 'cli.ts'),
          ...args,
        ],
        cwd: fx.projectRoot,
        env: {
          ...hostEnvironment(),
          HOME: fx.root,
          PATH: `${bin}:${dirname(Deno.execPath())}`,
          DENO_DIR: dependencyCache,
          ACE_STATE_DIR: fx.stateDirectory,
        },
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 30000,
        signal: new AbortController().signal,
      });

    const registered = await execute(['project', 'register', fx.manifestPath, '--json']);
    assert(registered.success && registered.data.exitCode === 0, JSON.stringify(registered));
    const { installationId } = JSON.parse(registered.data.stdout).result.data;
    await provisionDefault(fx, installationId);

    const ran = await execute(['task', 'fails', '--json']);
    assert(ran.success);
    assertEquals(ran.data.exitCode, 5, ran.data.stderr);

    const lines = ran.data.stdout.trimEnd().split('\n');
    assertEquals(lines.length, 1, ran.data.stdout);
    const envelope = JSON.parse(lines[0]);
    assertEquals(envelope.result.errors, ['task_failed']);
    assertEquals(envelope.report.childExitCode, 7);
    assert(ran.data.stderr.includes('child-stdout-marker'), ran.data.stderr);
    assert(ran.data.stderr.includes('child-stderr-marker'), ran.data.stderr);
    assert(!ran.data.stdout.includes('child-'), 'child output never reaches stdout');
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});

// --- Destructive task authorization tests (design.md §17.6) ---

const manifestWithDestructive = `schemaVersion: 1
project:
  id: task-cli-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [app]
startup:
  tasks: [migrate]
resources:
  volumes:
    data:
      purpose: development
tasks:
  migrate:
    service: app
    requires: [db]
    argv: [migrate]
    effect: idempotent-bootstrap
    affectedVolumes: [data]
  seed:
    service: app
    requires: [db]
    dependsOn: [migrate]
    argv: [seed]
    effect: writes-data
    affectedVolumes: [data]
  purge:
    service: app
    requires: [db]
    argv: [purge]
    effect: destructive
    affectedVolumes: [data]
  fails:
    service: app
    argv: [fail]
    effect: read-only
  test:
    service: app
    argv: [deno, task, test]
    targetedArgv: [deno, test]
    forwardArgs: append
    effect: read-only
`;

async function fixtureDestructive(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p4-dest-${name}-` });
  const projectRoot = join(root, 'project');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestWithDestructive);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  return { root, projectRoot, stateDirectory, manifestPath };
}

async function provisionNamed(
  fx: Awaited<ReturnType<typeof fixtureDestructive>>,
  installationId: string,
  name: string,
): Promise<Workspace> {
  const registryPath = join(fx.stateDirectory, 'registry.json');
  const registry = JSON.parse(await Deno.readTextFile(registryPath)) as Registry;
  const installation = registry.installations[installationId];

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId,
    name,
    root: installation.primaryRoot,
    composeProject: `${composeProject}-${name}`,
    selectedServices: ['app'],
    profiles: [],
    repositories: {},
    definitionHash: '',
    state: 'ready',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };

  registry.workspaces[workspace.id] = workspace;
  await Deno.writeTextFile(registryPath, JSON.stringify(registry));

  return workspace;
}

Deno.test(
  'destructive task without --allow-destructive returns data_deletion_not_authorized',
  async () => {
    const fx = await fixtureDestructive('no-flag');

    try {
      const world: World = { containers: {} };
      const session = await cli(fx, world);

      // No --allow-destructive: should be refused regardless of workspace.
      assertEquals(await session.invoke(['task', 'purge', '--json']), 2);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.result.errors, ['data_deletion_not_authorized']);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'destructive task with --allow-destructive but inferred workspace is refused',
  async () => {
    const fx = await fixtureDestructive('inferred');

    try {
      const world: World = { containers: {} };
      const session = await cli(fx, world);

      // --allow-destructive but no -w: workspace is inferred (default), so refused.
      assertEquals(await session.invoke(['task', 'purge', '--json', '--allow-destructive']), 2);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.result.errors, ['data_deletion_not_authorized']);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'destructive task with --allow-destructive and explicit -w on non-default runs',
  async () => {
    const fx = await fixtureDestructive('explicit');

    try {
      const world: World = { containers: {} };
      const session = await cli(fx, world);

      // Provision a named workspace.
      const namedWs = await provisionNamed(fx, session.installationId, 'staging');
      const labels = ownership(session.installationId, namedWs.id);
      world.containers['db-container'] = { service: 'db', status: 'running', labels };

      // --allow-destructive + explicit -w on non-default: should run.
      const code = await session.invoke([
        'task',
        'purge',
        '--json',
        '--allow-destructive',
        '-w',
        'staging',
      ]);

      assertEquals(code, 0);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.operation, 'Tasks.Run');
      assertEquals(envelope.result.data.task, 'purge');
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'destructive task with --allow-destructive and -w default under --json returns confirmation_required',
  async () => {
    const fx = await fixtureDestructive('json-default');

    try {
      const world: World = { containers: {} };
      const session = await cli(fx, world);

      // --allow-destructive + -w default + --json: confirmation_required (non-TTY).
      assertEquals(
        await session.invoke(['task', 'purge', '--json', '--allow-destructive', '-w', 'default']),
        2,
      );

      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.result.errors, ['confirmation_required']);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test(
  'destructive task with --allow-destructive and -w default under non-TTY returns confirmation_required',
  async () => {
    const fx = await fixtureDestructive('non-tty');

    try {
      const world: World = { containers: {} };
      const session = await cli(fx, world);

      // --allow-destructive + -w default but no --json: still confirmation_required (non-TTY).
      assertEquals(
        await session.invoke(['task', 'purge', '--allow-destructive', '-w', 'default']),
        2,
      );

      assertEquals(session.stdout.length, 1);
      assert(session.stdout[0].startsWith('confirmation_required: '), session.stdout[0]);
    } finally {
      await Deno.remove(fx.root, { recursive: true });
    }
  },
);

Deno.test('--yes without --allow-destructive is still refused for destructive tasks', async () => {
  const fx = await fixtureDestructive('yes-no-flag');

  try {
    const world: World = { containers: {} };
    const session = await cli(fx, world);

    // --yes alone does not authorize destructive tasks.
    assertEquals(await session.invoke(['task', 'purge', '--json', '--yes']), 2);
    const envelope = singleEnvelope(session.stdout);
    assertEquals(envelope.result.errors, ['data_deletion_not_authorized']);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});
