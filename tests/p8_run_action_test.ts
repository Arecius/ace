import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { succeed } from '@/core/operation.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import type { Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const composeProject = 'ace-run-action-default-abcd1234';

const manifestYaml = `schemaVersion: 1
project:
  id: run-action-fixture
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
  console:
    service: app
    interactive: true
    argv: [sh]
    effect: read-only
  shell:
    service: app
    mode: exec
    interactive: true
    argv: [sh]
    effect: read-only
  wrapped:
    service: app
    dependsOn: [console]
    argv: [wrapped]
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
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p8-run-action-${name}-` });
  const projectRoot = join(root, 'project');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  return { root, projectRoot, stateDirectory, manifestPath };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function provision(
  fx: Fixture,
  installationId: string,
  name: string,
  project: string,
): Promise<Workspace> {
  const registryPath = join(fx.stateDirectory, 'registry.json');
  const registry = JSON.parse(await Deno.readTextFile(registryPath)) as Registry;
  const installation = registry.installations[installationId];

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId,
    name,
    root: installation.primaryRoot,
    composeProject: project,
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
    'dev.ace.project': 'run-action-fixture',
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
  const workspace = await provision(fx, installationId, 'default', composeProject);
  const blue = await provision(fx, installationId, 'blue', `${composeProject}-blue`);
  stderr.length = 0;

  // Process calls made while registering belong to setup, not to the command under test.
  requests.length = 0;

  return { invoke, stdout, stderr, requests, installationId, workspace, blue };
}

function singleEnvelope(stdout: string[]) {
  assertEquals(stdout.length, 1);
  const lines = stdout[0].trimEnd().split('\n');
  assertEquals(lines.length, 1);

  return JSON.parse(lines[0]);
}

// Compose argv minus the per-invocation operation label, so two invocations compare equal.
function stable(tails: string[][]): string[][] {
  return tails.map((tail) =>
    tail.filter((argument, index) => argument !== '--label' && tail[index - 1] !== '--label'),
  );
}

function composeRequests(requests: ProcessRequest[], verb: string): ProcessRequest[] {
  return requests.filter(
    (request) => request.argv[0] === 'compose' && composeTail(request.argv)[0] === verb,
  );
}

async function withSession(
  name: string,
  world: World,
  body: (session: Awaited<ReturnType<typeof cli>>, fx: Fixture) => Promise<void>,
) {
  const fx = await fixture(name);

  try {
    await body(await cli(fx, world), fx);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
}

Deno.test(
  'run without an action lists every declared action read-only in one envelope',
  async () => {
    await withSession('list', { containers: {} }, async (session, fx) => {
      const registryPath = join(fx.stateDirectory, 'registry.json');
      const before = await Deno.readTextFile(registryPath);

      assertEquals(await session.invoke(['run', '--json']), 0);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.operation, 'Tasks.List');
      assertEquals(envelope.result.success, true);

      assertEquals(envelope.result.data, [
        { name: 'console', mode: 'run', effect: 'read-only', interactive: true },
        { name: 'fails', mode: 'run', effect: 'read-only', interactive: false },
        { name: 'migrate', mode: 'run', effect: 'idempotent-bootstrap', interactive: false },
        { name: 'seed', mode: 'run', effect: 'writes-data', interactive: false },
        { name: 'shell', mode: 'exec', effect: 'read-only', interactive: true },
        { name: 'test', mode: 'run', effect: 'read-only', interactive: false },
        { name: 'wrapped', mode: 'run', effect: 'read-only', interactive: false },
      ]);

      assertEquals(session.requests, []);
      assertEquals(await Deno.readTextFile(registryPath), before);

      // Deterministic: a second listing is byte-identical.
      const first = session.stdout[0];
      session.stdout.splice(0);
      assertEquals(await session.invoke(['run', '--json']), 0);
      assertEquals(
        session.stdout[0].replace(/"invocationId":"[^"]*"/, ''),
        first.replace(/"invocationId":"[^"]*"/, ''),
      );

      // The listing takes no forwarded arguments.
      session.stdout.splice(0);
      assertEquals(await session.invoke(['run', '--json', '--', 'x']), 2);
      assertEquals(singleEnvelope(session.stdout).result.errors, ['arguments_invalid']);
    });
  },
);

Deno.test('run <action> equals task <action>: same plan, same compose calls', async () => {
  await withSession('parity', { containers: {} }, async (session) => {
    assertEquals(await session.invoke(['task', 'seed', '--json']), 0);
    const viaTask = singleEnvelope(session.stdout);
    const taskCalls = stable(composeTails(session.requests));

    session.stdout.splice(0);
    session.requests.splice(0);
    assertEquals(await session.invoke(['run', 'seed', '--json']), 0);
    const viaRun = singleEnvelope(session.stdout);

    assertEquals(viaRun.operation, 'Tasks.Run');
    assertEquals(viaRun.operation, viaTask.operation);
    assertEquals(viaRun.result, viaTask.result);
    assertEquals(viaRun.result.data, { task: 'seed', completed: ['migrate', 'seed'] });
    assertEquals(stable(composeTails(session.requests)), taskCalls);
    assertEquals(runCommands(session.requests).length, 2);
  });
});

Deno.test('run resolves the default workspace from the cwd and a named one with -w', async () => {
  await withSession('workspaces', { containers: {} }, async (session) => {
    assertEquals(await session.invoke(['run', 'fails', '--json']), 0);
    assertEquals(singleEnvelope(session.stdout).workspace, 'default');

    const projectNames = (requests: ProcessRequest[]) =>
      composeRequests(requests, 'run').map((request) => {
        const { argv } = request;

        return argv[argv.indexOf('--project-name') + 1];
      });

    assertEquals(projectNames(session.requests), [composeProject]);

    session.stdout.splice(0);
    session.requests.splice(0);
    assertEquals(await session.invoke(['run', 'fails', '-w', 'blue', '--json']), 0);
    assertEquals(singleEnvelope(session.stdout).workspace, 'blue');
    assertEquals(projectNames(session.requests), [`${composeProject}-blue`]);

    session.stdout.splice(0);
    assertEquals(await session.invoke(['run', '-w', 'blue', '--json']), 0);
    assertEquals(singleEnvelope(session.stdout).workspace, 'blue');
  });
});

Deno.test(
  'run forwards literal args after -- and refuses them for tasks that do not append',
  async () => {
    await withSession('forward', { containers: {} }, async (session) => {
      const literal = ['--filter', 'a b', '--json', '$(whoami)', '-w', 'other'];

      assertEquals(await session.invoke(['run', 'test', '--json', '--', ...literal]), 0);
      singleEnvelope(session.stdout);
      assertEquals(runCommands(session.requests), [['deno', 'test', ...literal]]);

      session.stdout.splice(0);
      session.requests.splice(0);
      assertEquals(await session.invoke(['run', 'fails', '--json', '--', 'x']), 2);
      assertEquals(singleEnvelope(session.stdout).result.errors, ['task_arguments_not_allowed']);
      assertEquals(session.requests, []);
    });
  },
);

Deno.test('run with an unknown action fails task_unknown before any process call', async () => {
  await withSession('unknown', { containers: {} }, async (session) => {
    assertEquals(await session.invoke(['run', 'missing', '--json']), 2);
    assertEquals(singleEnvelope(session.stdout).result.errors, ['task_unknown']);
    assertEquals(session.requests, []);
  });
});

Deno.test(
  'interactive run: exact compose argv without -T, inherited stdin and output, no timeout',
  async () => {
    await withSession('interactive-run', { containers: {} }, async (session) => {
      assertEquals(await session.invoke(['run', 'console']), 0);

      const [request, ...rest] = composeRequests(session.requests, 'run');
      assertEquals(rest, []);
      assertEquals(request.stdin, 'inherit');
      assertEquals(request.output, 'inherit');
      assertEquals(request.timeoutMs, null);

      const tail = composeTail(request.argv);
      assertEquals(tail.includes('-T'), false);
      assertEquals(stable([tail]), [['run', '--rm', '--no-deps', 'app', 'sh']]);
    });
  },
);

Deno.test(
  'non-interactive run keeps -T, closed stdin, streamed output and the task timeout',
  async () => {
    await withSession('noninteractive', { containers: {} }, async (session) => {
      assertEquals(await session.invoke(['run', 'fails', '--json']), 0);
      const [request] = composeRequests(session.requests, 'run');
      assertEquals(request.stdin, 'closed');
      assertEquals(request.output, 'stream');
      assertEquals(request.timeoutMs, 600000);
      assertEquals(stable([composeTail(request.argv)]), [
        ['run', '--rm', '--no-deps', '-T', 'app', 'fail'],
      ]);
    });
  },
);

Deno.test('interactive exec: exec without -T, inherited stdin and output, no timeout', async () => {
  const world: World = { containers: {} };

  await withSession('interactive-exec', world, async (session) => {
    world.containers['app-container'] = {
      service: 'app',
      status: 'running',
      labels: {
        ...ownership(session.installationId, session.workspace.id),
        'com.docker.compose.project': composeProject,
      },
    };

    assertEquals(await session.invoke(['run', 'shell']), 0);
    const [request, ...rest] = composeRequests(session.requests, 'exec');
    assertEquals(rest, []);
    assertEquals(composeTail(request.argv), ['exec', 'app', 'sh']);
    assertEquals(request.stdin, 'inherit');
    assertEquals(request.output, 'inherit');
    assertEquals(request.timeoutMs, null);
  });
});

Deno.test(
  'interactive tasks refuse --json before any process call, directly or as a dependency',
  async () => {
    await withSession('json', { containers: {} }, async (session) => {
      for (const action of ['console', 'shell', 'wrapped']) {
        for (const command of ['run', 'task']) {
          session.stdout.splice(0);
          assertEquals(await session.invoke([command, action, '--json']), 2);
          assertEquals(singleEnvelope(session.stdout).result.errors, [
            'interactive_json_not_allowed',
          ]);
        }
      }

      assertEquals(session.requests, []);
    });
  },
);

Deno.test(
  'interactive run reports the child exit status and keeps its output untouched',
  async () => {
    const world: World = { containers: {}, onRun: () => outcome({ exitCode: 7 }) };

    await withSession('interactive-exit', world, async (session) => {
      assertEquals(await session.invoke(['run', 'console']), 5);
      assertEquals(session.stdout.join('').includes('task_failed'), true);
    });
  },
);

Deno.test(
  'cancelling an interactive run exits 130 and removes only its own container',
  async () => {
    const controller = new AbortController();
    const owner: Record<string, string> = {};

    const world: World = {
      containers: {},
      onRun: (tail) => {
        const label = tail[tail.indexOf('--label') + 1];
        world.containers['task-container'] = {
          service: 'app',
          status: 'running',
          labels: { ...owner, 'dev.ace.operation': label.slice('dev.ace.operation='.length) },
        };

        controller.abort();

        return outcome({ exitCode: null, cancelled: true });
      },
    };

    await withSession('interactive-cancel', world, async (session) => {
      Object.assign(owner, ownership(session.installationId, session.workspace.id));

      assertEquals(await session.invoke(['run', 'console'], controller.signal), 130);

      const removals = session.requests.filter((request) => request.argv[0] === 'rm');
      assertEquals(
        removals.map((request) => request.argv.slice(0, 2)),
        [['rm', '--force']],
      );

      assertEquals(removals[0].argv[2], 'task-container');
    });
  },
);

Deno.test(
  'task <task> keeps its old behaviour for non-interactive tasks and the old list-free syntax',
  async () => {
    await withSession('old-task', { containers: {} }, async (session) => {
      assertEquals(await session.invoke(['task', 'seed', '--json']), 0);
      const envelope = singleEnvelope(session.stdout);
      assertEquals(envelope.operation, 'Tasks.Run');
      assertEquals(envelope.result.data, { task: 'seed', completed: ['migrate', 'seed'] });

      for (const request of composeRequests(session.requests, 'run')) {
        assertEquals(composeTail(request.argv).includes('-T'), true);
        assertEquals(request.stdin, 'closed');
      }

      // `ace task` without a name is still a usage error, not a listing.
      session.stdout.splice(0);
      assertEquals(await session.invoke(['task', '--json']), 2);
      assertEquals(singleEnvelope(session.stdout).result.errors, ['arguments_invalid']);
    });
  },
);

Deno.test('a non-boolean interactive value makes the manifest invalid', async () => {
  const fx = await fixture('schema');

  try {
    await Deno.writeTextFile(
      fx.manifestPath,
      manifestYaml.replace(
        'interactive: true\n    argv: [sh]\n    effect: read-only\n  shell',
        'interactive: "yes"\n    argv: [sh]\n    effect: read-only\n  shell',
      ),
    );

    const stdout: string[] = [];

    const code = await runCli({
      args: ['project', 'register', fx.manifestPath, '--json'],
      cwd: fx.projectRoot,
      environment: {},
      stateDirectory: fx.stateDirectory,
      runner: fakeRunner({ containers: {} }).runner,
      stdout: (output) => {
        stdout.push(output);
      },
      stderr: () => {},
    });

    assertEquals(code, 2);
    assertEquals(singleEnvelope(stdout).result.errors, ['manifest_invalid']);
  } finally {
    await Deno.remove(fx.root, { recursive: true });
  }
});
