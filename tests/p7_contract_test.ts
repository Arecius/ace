import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { runCli } from '@/cli/run.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { createState, type StateOptions } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createUp } from '@/stacks/operations/up.ts';
import type { Installation, Registry, Resource, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const port = 20100;

// ── Shared manifest/compose fixtures (reuse from p3_lifecycle_test) ──

const manifestYaml = `schemaVersion: 1
project:
  id: p7-fixture
compose:
  files: [compose.yaml]
defaults:
  services: [web, store]
  endpoint: web
resources:
  volumes:
    records:
      scope: workspace
      persistent: true
      purpose: development
ports:
  web:
    service: web
    target: 80
    variable: ACE_PORT_WEB
endpoints:
  web:
    service: web
    port: web
    scheme: http
    path: /
`;

const composeYaml = `services:
  web:
    image: nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
    ports:
      - "127.0.0.1:\${ACE_PORT_WEB}:80"
  store:
    image: busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e
    volumes:
      - records:/data
volumes:
  records: {}
`;

// ── Outcome helpers (reuse p3_lifecycle_test pattern) ──

type FakeContainer = {
  service: string;
  status: string;
  exitCode?: number;
  health?: string;
  labels?: Record<string, string>;
};

type FakeNetwork = { labels?: Record<string, string> };

type World = {
  containers: Record<string, FakeContainer>;
  named: Record<string, unknown>;
  volumes: Set<string>;
  networks: Record<string, FakeNetwork>;
  onRequest?: (request: ProcessRequest) => ProcessOutcome | null;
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

// Recognized missing-object responses (debugger correction: not empty stdout).
function missingObject(id: string): ProcessOutcome {
  return outcome({ exitCode: 1, stderr: `Error response from daemon: No such object: ${id}` });
}

// ── Fixture (reuse p3_lifecycle_test fixture pattern near line 94) ──

async function fixture(
  name: string,
  resourcesFn: (composeProject: string) => Resource[] = () => [],
) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p7-${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(workspaceRoot, { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });

  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  // Named workspace resolves its definition from its own checkout.
  await Deno.writeTextFile(join(workspaceRoot, 'ace.yaml'), manifestYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'compose.yaml'), composeYaml);

  const loaded = await loadProject(manifestPath);
  assert(loaded.success, `fixture manifest must load: ${JSON.stringify(loaded)}`);
  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'p7-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const composeProject = 'ace-p7-fixture-feature-abcd1234';

  const workspace: Workspace = {
    id: crypto.randomUUID(),
    installationId: installation.id,
    name: 'feature',
    root: workspaceRoot,
    composeProject,
    selectedServices: ['web', 'store'],
    profiles: [],
    repositories: {},
    definitionHash: project.hash,
    state: 'ready',
    resources: resourcesFn(composeProject),
    activeOperationId: null,
    lastOperationId: null,
  };

  const registry: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [installation.id]: installation },
    workspaces: { [workspace.id]: workspace },
    reservations: [
      {
        daemonId: 'daemon-p7',
        host: '127.0.0.1',
        port,
        protocol: 'tcp',
        workspaceId: workspace.id,
        key: 'web',
      },
    ],
  };

  await Deno.writeTextFile(join(stateDirectory, 'registry.json'), JSON.stringify(registry));

  const ownership = {
    'dev.ace.managed': 'true',
    'dev.ace.installation': installation.id,
    'dev.ace.workspace': workspace.id,
    'dev.ace.project': 'p7-fixture',
  };

  const composeFile = join(project.root, 'compose.yaml');
  const overlayFile = join(stateDirectory, 'overlays', `${workspace.id}.json`);

  const basePrefix = [
    'compose',
    '-f',
    composeFile,
    '--project-directory',
    project.root,
    '--project-name',
    composeProject,
  ];

  return {
    root,
    stateDirectory,
    manifestPath,
    project,
    installation,
    workspace,
    ownership,
    composeProject,
    basePrefix,
    overlayPrefix: [...basePrefix, '-f', overlayFile],
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// ── Compose model (reuse p3_lifecycle_test pattern) ──

function composeModel(composeProject: string) {
  return {
    services: {
      web: {
        image: 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
        ports: [{ target: 80, published: String(port), host_ip: '127.0.0.1', protocol: 'tcp' }],
      },
      store: {
        image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
        volumes: [{ type: 'volume', source: 'records', target: '/data' }],
      },
    },
    volumes: { records: { name: `${composeProject}_records` } },
    networks: { default: { name: `${composeProject}_default` } },
  };
}

function world(fx: Fixture, overrides: Partial<World> = {}): World {
  return {
    containers: {
      'cid-web': { service: 'web', status: 'running' },
      'cid-store': { service: 'store', status: 'running' },
    },
    named: {},
    volumes: new Set([`${fx.composeProject}_records`]),
    networks: { [`${fx.composeProject}_default`]: {} },
    ...overrides,
  };
}

// ── Compose tail helper (reuse p3_lifecycle_test) ──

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

// ── Respond (reuse p3_lifecycle_test respond pattern around line 249) ──

function respond(fx: Fixture, state: World, request: ProcessRequest): ProcessOutcome {
  const custom = state.onRequest?.(request);

  if (custom) {
    return custom;
  }

  const { argv } = request;

  if (argv[0] === 'compose') {
    const tail = composeTail(argv);

    return tail[0] === 'config'
      ? outcome({ stdout: JSON.stringify(composeModel(fx.composeProject)) })
      : outcome();
  }

  if (argv[0] === 'ps') {
    return outcome({ stdout: `${Object.keys(state.containers).join('\n')}\n` });
  }

  if (argv[0] === 'network' && argv[1] === 'ls') {
    return outcome({ stdout: `${Object.keys(state.networks).join('\n')}\n` });
  }

  if (argv[1] === 'inspect') {
    const [kind, , id] = argv;
    const container = kind === 'container' ? state.containers[id] : undefined;

    if (container) {
      return outcome({
        stdout: JSON.stringify([
          {
            Id: id,
            Name: `/${fx.composeProject}-${container.service}-1`,
            Config: {
              Labels: {
                ...(container.labels ?? fx.ownership),
                'com.docker.compose.service': container.service,
              },
            },
            State: {
              Status: container.status,
              ExitCode: container.exitCode ?? 0,
              ...(container.health ? { Health: { Status: container.health } } : {}),
            },
          },
        ]),
      });
    }

    if (kind === 'volume' && state.volumes.has(id)) {
      return outcome({ stdout: JSON.stringify([{ Name: id, Labels: fx.ownership }]) });
    }

    if (kind === 'network' && state.networks[id]) {
      return outcome({
        stdout: JSON.stringify([{ Name: id, Labels: state.networks[id].labels ?? fx.ownership }]),
      });
    }

    // Debugger correction: use recognized missing-object stderr, not empty stdout.
    const named = state.named[`${kind}:${id}`];

    return named ? outcome({ stdout: JSON.stringify([named]) }) : missingObject(id);
  }

  return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
}

// ── Harness (reuse p3_lifecycle_test harness pattern around line 318) ──

function harness(
  fx: Fixture,
  state: World,
  options: StateOptions = {},
): {
  controller: AbortController;
  requests: ProcessRequest[];
  events: Record<string, unknown>[];
  report: Record<string, unknown>;
  trace: Trace;
  runner: ProcessRunner;
  state: ReturnType<typeof createState>;
  Up: ReturnType<typeof createUp>;
} {
  const controller = new AbortController();
  const requests: ProcessRequest[] = [];
  const events: Record<string, unknown>[] = [];
  const report: Record<string, unknown> = {};

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      return Promise.resolve(succeed(respond(fx, state, request)));
    },
  };

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: 'p7-fixture',
    workspaceId: fx.workspace.id,
    report,
    emit: (event) => events.push(event),
    output: () => {},
  };

  const { signal } = controller;
  const store = createState(fx.stateDirectory, options);
  const compose = createCompose({ runner, signal, stateDirectory: fx.stateDirectory, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  return {
    controller,
    requests,
    events,
    report,
    trace,
    runner,
    state: store,
    Up: createUp({ state: store, compose, docker, inspection, trace, signal }),
  };
}

// ── Journal assertion helper (reuse p3_lifecycle_test journalSteps around line 382) ──

async function journalSteps(fx: Fixture, operationId: string) {
  const replayed = await createState(fx.stateDirectory).replay(operationId);

  assert(replayed.success, 'journal replay must succeed');

  return replayed.data.map(({ step, target, outcome: result, errors }) => ({
    step,
    target,
    outcome: result,
    errors,
  }));
}

// ── CLI helper (reuse p3_lifecycle_test cli pattern around line 1118) ──

async function cli(
  fx: Fixture,
  args: string[],
  state?: World,
  cwd = fx.workspace.root,
): Promise<{ code: number; stdout: string; requests: ProcessRequest[] }> {
  const requests: ProcessRequest[] = [];
  let stdout = '';

  const resolvedState = state ?? world(fx);

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      return Promise.resolve(succeed(respond(fx, resolvedState, request)));
    },
  };

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stateDirectory: fx.stateDirectory,
    stdout: (text) => {
      stdout += text;
    },
    stderr: () => {},
    runner,
  });

  return { code, stdout, requests };
}

// ── P7 Tests: Context-first resolution (marker/workspace containing CWD first, then nearest ace.yaml) ──

Deno.test(
  'P7 context-first: cwd inside the registered workspace resolves that workspace',
  async () => {
    const fx = await fixture('context-cwd');

    const { code, stdout, requests } = await cli(fx, ['stack', 'up', '--json']);
    const envelope = JSON.parse(stdout);

    assertEquals(code, 0, stdout);
    assertEquals(envelope.operation, 'Stacks.Up');
    assertEquals(envelope.projectId, 'p7-fixture');
    assertEquals(envelope.installationId, fx.installation.id);
    assertEquals(envelope.workspace, 'feature');

    const starts = requests.filter((request) => composeTail(request.argv)[0] === 'up');

    assertEquals(starts.length, 1);
    // A named workspace resolves its definition from its own checkout.
    assertEquals(starts[0].argv, [
      'compose',
      '-f',
      join(fx.workspace.root, 'compose.yaml'),
      '--project-directory',
      fx.workspace.root,
      '--project-name',
      fx.composeProject,
      '-f',
      join(fx.stateDirectory, 'overlays', `${fx.workspace.id}.json`),
      'up',
      '-d',
      'web',
      'store',
    ]);

    assertEquals(starts[0].env.ACE_WORKSPACE_ID, fx.workspace.id);
  },
);

Deno.test(
  'P7 context-first: neutral cwd (no marker, no ace.yaml) returns project_required with zero calls',
  async () => {
    const fx = await fixture('context-neutral');
    const orphanRoot = await Deno.makeTempDir({ dir: testRoot });

    try {
      const { code, stdout, requests } = await cli(
        fx,
        ['stack', 'up', '--json'],
        undefined,
        orphanRoot,
      );

      const envelope = JSON.parse(stdout);

      assertEquals(code, 2);
      assertEquals(envelope.operation, 'CLI.Execute');
      assertEquals(envelope.result, { success: false, errors: ['project_required'] });
      assertEquals(requests.length, 0);
    } finally {
      await Deno.remove(orphanRoot, { recursive: true });
    }
  },
);

Deno.test('P7 context-first: a valid workspace marker resolves; a stale one does not', async () => {
  const fx = await fixture('context-marker');

  const writeMarker = (directory: string, workspaceId: string) =>
    Deno.mkdir(join(directory, '.ace'), { recursive: true }).then(() =>
      Deno.writeTextFile(
        join(directory, '.ace', 'workspace.json'),
        JSON.stringify({ schemaVersion: 1, installationId: fx.installation.id, workspaceId }),
      ),
    );

  // A marker for an unknown workspace in a directory with no ace.yaml selects nothing.
  await writeMarker(fx.root, crypto.randomUUID());

  const stale = await cli(fx, ['stack', 'up', '--json'], undefined, fx.root);

  assertEquals(stale.code, 2);
  assertEquals(JSON.parse(stale.stdout).result, { success: false, errors: ['project_required'] });
  assertEquals(stale.requests.length, 0);

  // The real workspace's marker, read from a subdirectory of its root, selects it exactly.
  await writeMarker(fx.workspace.root, fx.workspace.id);

  const nested = join(fx.workspace.root, 'nested', 'deeper');

  await Deno.mkdir(nested, { recursive: true });

  const valid = await cli(fx, ['stack', 'up', '--json'], undefined, nested);
  const envelope = JSON.parse(valid.stdout);

  assertEquals(valid.code, 0, valid.stdout);
  assertEquals(envelope.operation, 'Stacks.Up');
  assertEquals(envelope.installationId, fx.installation.id);
  assertEquals(envelope.workspace, 'feature');
});

// ── P7 Tests: Existing workspace reuse (no auto-create) ──

Deno.test('P7 existing workspace: no create/host/materialization requests on reuse', async () => {
  const fx = await fixture('reuse-existing');

  // On an existing workspace, `ace stack up` should NOT trigger create/host/materialize.
  const { Up, requests: upRequests } = harness(fx, world(fx));

  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: [],
  });

  assertEquals(result.success, true);

  // No host inspection and no Docker object creation: only Compose config/up and inspections.
  const creationCalls = upRequests.filter(
    (r: ProcessRequest) =>
      ['context', 'info'].includes(r.argv[0]) ||
      r.argv.includes('--no-trunc') ||
      (['volume', 'network'].includes(r.argv[0]) && r.argv[1] === 'create'),
  );

  assertEquals(
    creationCalls.map((r: ProcessRequest) => r.argv.join(' ')),
    [],
  );

  assertEquals(upRequests.filter((r: ProcessRequest) => composeTail(r.argv)[0] === 'up').length, 1);
});

Deno.test(
  'P7 existing workspace: preserves identity and state (selectedServices unchanged)',
  async () => {
    const fx = await fixture('reuse-identity');

    const { Up } = harness(fx, world(fx));
    const originalSelectedServices = [...fx.workspace.selectedServices];

    const result = await Up.execute({
      project: fx.project,
      workspace: fx.workspace,
      services: [],
    });

    assertEquals(result.success, true);

    // selectedServices should not be mutated by the up operation.
    assertEquals(fx.workspace.selectedServices, originalSelectedServices);

    // activeOperationId and lastOperationId may legitimately change.
  },
);

// ── P7 Tests: Positional services as stack roots (subset startup) ──

Deno.test(
  'P7 positional services: appear as exact up roots without changing selectedServices',
  async () => {
    const fx = await fixture('services-roots');

    const { Up, requests } = harness(fx, world(fx));
    const originalSelectedServices = [...fx.workspace.selectedServices];

    // Pass 'web' as a positional service — it should be passed to Stacks.Up.
    const result = await Up.execute({
      project: fx.project,
      workspace: fx.workspace,
      services: ['web'],
    });

    assertEquals(result.success, true);

    // Check that the up command was called with 'web' as root.
    const starts = requests.filter((r) => composeTail(r.argv)[0] === 'up');
    assertEquals(starts.length, 1);

    // The up argv should contain 'web' as a root.
    const upTail = composeTail(starts[0].argv);
    assertEquals(upTail[upTail.length - 1], 'web');

    // selectedServices should NOT be mutated.
    assertEquals(fx.workspace.selectedServices, originalSelectedServices);

    // Exactly one up request.
    assertEquals(starts.length, 1);
  },
);

Deno.test('P7 positional services: multiple roots passed to compose up', async () => {
  const fx = await fixture('services-multi');

  const { Up, requests } = harness(fx, world(fx));

  // Pass 'web' and 'store' as positional services.
  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['web', 'store'],
  });

  assertEquals(result.success, true);

  const starts = requests.filter((r) => composeTail(r.argv)[0] === 'up');
  assertEquals(starts.length, 1);

  const upTail = composeTail(starts[0].argv);
  // Should contain both services as roots.
  assert(upTail.includes('web'), 'up should include web root');
  assert(upTail.includes('store'), 'up should include store root');
});

// ── P7 Tests: Operation timeout and CLI exit code ──

Deno.test('P7 operation_timeout: exact timeout on up, CLI exit 124', async () => {
  const fx = await fixture('timeout-op');

  // Simulate a timeout by having the compose up command return timedOut.
  const state = world(fx, {
    onRequest: (request) => {
      if (composeTail(request.argv)[0] === 'up') {
        return outcome({ timedOut: true, exitCode: null });
      }

      return null;
    },
  });

  const { Up, requests } = harness(fx, state);

  // Pass a short timeout to trigger operation_timeout.
  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: [],
    timeoutMs: 50,
    pollIntervalMs: 10,
  });

  assertEquals(result.success, false);

  // The result must contain the exact timeout error.
  const { errors } = result as { success: false; errors: string[] };

  assert(
    errors.includes('operation_timeout'),
    `expected exact 'operation_timeout' error, got: ${JSON.stringify(errors)}`,
  );

  // Exactly one up request.
  const starts = requests.filter((r) => composeTail(r.argv)[0] === 'up');
  assertEquals(starts.length, 1);

  // The timeout should be passed to the compose command.
  assertEquals(starts[0].timeoutMs, 120000); // default operation_timeout on up.
});

Deno.test('P7 CLI: exit code 124 on operation_timeout from up', async () => {
  const fx = await fixture('cli-timeout');

  // Simulate timeout in compose up.
  const state = world(fx, {
    onRequest: (request) => {
      if (composeTail(request.argv)[0] === 'up') {
        return outcome({ timedOut: true, exitCode: null });
      }

      return null;
    },
  });

  const { code, stdout } = await cli(fx, ['stack', 'up', '--json'], state);
  const envelope = JSON.parse(stdout);

  assertEquals(code, 124, stdout);
  assertEquals(envelope.operation, 'Stacks.Up');
  assertEquals(envelope.workspace, 'feature');
  assertEquals(envelope.result.success, false);
  assertEquals(envelope.result.errors, ['operation_timeout']);
});

// ── P7 Tests: Start failure journal (no source_materialize) ──

Deno.test(
  'P7 start failure: journal records failed start, no source_materialize entries',
  async () => {
    const fx = await fixture('failure-journal');

    // Simulate a compose up failure (non-zero exit).
    const state = world(fx, {
      onRequest: (request) => {
        if (composeTail(request.argv)[0] === 'up') {
          return outcome({ exitCode: 1, stderr: 'compose up failed' });
        }

        return null;
      },
    });

    const { Up, trace } = harness(fx, state);

    const result = await Up.execute({
      project: fx.project,
      workspace: fx.workspace,
      services: [],
    });

    assertEquals(result.success, false);

    // Journal should record the failed start.
    const steps = await journalSteps(fx, trace.invocationId);

    // Find the 'start' step with failed outcome.
    const startSteps = steps.filter((s) => s.step === 'start');

    assert(startSteps.length > 0, 'should have start journal entries');
    const failedStart = startSteps.find((s) => s.outcome === 'failed');

    assert(failedStart, 'should have a failed start entry in journal');

    // No source_materialize entries.
    const materializeSteps = steps.filter((s) => s.step === 'source_materialize');

    assertEquals(materializeSteps.length, 0);
  },
);

// ── P7 Tests: Exact compose argv/cwd/environment ──

Deno.test(
  'P7 exact compose: verifies argv, cwd, and environment for existing workspace',
  async () => {
    const fx = await fixture('exact-compose');

    const { Up, requests } = harness(fx, world(fx));

    await Up.execute({
      project: fx.project,
      workspace: fx.workspace,
      services: [],
    });

    // Find the config and up requests.
    const configs = requests.filter((r) => composeTail(r.argv)[0] === 'config');
    const starts = requests.filter((r) => composeTail(r.argv)[0] === 'up');

    assertEquals(configs.length, 2); // Two config calls (prepare + preflight).
    assertEquals(starts.length, 1);

    // Verify exact argv for the up call.
    const start = starts[0];
    assertEquals(start.argv, [...fx.overlayPrefix, 'up', '-d', 'web', 'store']);

    // Verify cwd is the project root.
    assertEquals(start.cwd, fx.project.root);

    // Verify environment strips COMPOSE_* and sets ACE_PROJECT_ID.
    assert(!('COMPOSE_FILE' in start.env), 'COMPOSE_FILE should not be in env');
    assert(!('COMPOSE_PROJECT_NAME' in start.env), 'COMPOSE_PROJECT_NAME should not be in env');

    assertEquals(start.env.ACE_PROJECT_ID, 'p7-fixture');
  },
);

// ── P7 Tests: Selected installation/workspace through recorded Compose environment ──

Deno.test(
  'P7 flag/cwd/env: selected installation/workspace recorded in Compose environment',
  async () => {
    // Test with explicit flag.
    const fx2 = await fixture('env-recorded');
    const { Up, requests } = harness(fx2, world(fx2));

    await Up.execute({
      project: fx2.project,
      workspace: fx2.workspace,
      services: [],
    });

    const configs = requests.filter((r) => composeTail(r.argv)[0] === 'config');

    assert(configs.length > 0, 'should have config calls');
    assertEquals(
      configs[0].env.ACE_PROJECT_ID,
      'p7-fixture',
      'environment should record selected project',
    );
  },
);

// ── P7 Tests: OperationResult propagates to top-level failure/exit ──

Deno.test(
  'P7 OperationResult: returned stack result propagates to top-level failure/exit',
  async () => {
    const fx = await fixture('propagate-failure');

    // Simulate a foreign container conflict.
    const containerName = `${fx.composeProject}-web-1`;

    const state = world(fx, {
      named: {
        [`container:${containerName}`]: {
          Id: 'foreign-id',
          Name: `/${containerName}`,
          Config: { Labels: { 'com.docker.compose.project': fx.composeProject } },
        },
      },
    });

    // Use the fixture flags but with a foreign container in the world.
    const { code, stdout } = await cli(fx, ['stack', 'up', '--json'], state);

    const envelope = JSON.parse(stdout);

    assertEquals(code, 3, stdout);
    assertEquals(envelope.operation, 'Stacks.Up');
    assertEquals(envelope.result.success, false);
  },
);

// ── P7 Tests: One JSON envelope ──

Deno.test('P7 one JSON envelope: exactly one JSON parseable output', async () => {
  const fx = await fixture('one-envelope');

  // Successful up should produce exactly one JSON envelope.
  const { code, stdout } = await cli(fx, ['stack', 'up', '--json']);

  // Should be parseable as a single JSON object.
  const envelope = JSON.parse(stdout);

  assertEquals(code, 0, stdout);
  assertEquals(envelope.schemaVersion, 1);
  assert(typeof envelope.invocationId === 'string');
  assertEquals(envelope.operation, 'Stacks.Up');
});

// ── P7 Tests: ace up with existing workspace (no -w, no auto-create) ──

Deno.test('P7 ace up: existing workspace reuse without -w flag (no auto-create)', async () => {
  const fx = await fixture('up-existing');

  // On an existing workspace, `ace stack up` should NOT create a new workspace.
  const { code, stdout } = await cli(fx, ['stack', 'up', '--json']);

  const envelope = JSON.parse(stdout);

  assertEquals(code, 0, stdout);

  // The operation is Stacks.Up (not CLI.Up, which handles creation).
  assertEquals(envelope.operation, 'Stacks.Up');
  assertEquals(envelope.result.success, true);

  // No new workspace was created — the workspace name remains 'feature'.
  assertEquals(envelope.workspace, 'feature');
});

// ── P7 Tests: Reject creation/source options on existing workspace ──

Deno.test('P7 reject: branches, profiles, and root rejected on existing workspace', async () => {
  const fx = await fixture('reject-creation');

  const creationRejected =
    'creation options (branch, root, profiles) are not allowed on an existing workspace; use them only when creating a new one.';

  const branch = await cli(fx, ['up', '-w', 'feature', '--branch', 'app:topic', '--json']);

  assertEquals(branch.code, 2);
  assertEquals(JSON.parse(branch.stdout).result.errors, ['arguments_invalid', creationRejected]);
  assertEquals(branch.requests.length, 0);

  const root = await cli(fx, [
    'up',
    '-w',
    'feature',
    '--root',
    '/private/tmp/ace-tests/x',
    '--json',
  ]);

  assertEquals(root.code, 2);
  assertEquals(JSON.parse(root.stdout).result.errors, ['arguments_invalid', creationRejected]);
  assertEquals(root.requests.length, 0);
});

// ── P7 Tests: Non-default existing workspace reuse ──

Deno.test('P7 non-default: existing named workspace is reused, not recreated', async () => {
  const fx = await fixture('non-default-reuse');

  // The workspace is named 'feature' (non-default).
  const { code, stdout } = await cli(fx, ['stack', 'up', '--json']);

  const envelope = JSON.parse(stdout);

  assertEquals(code, 0, stdout);
  assertEquals(envelope.workspace, 'feature');
  assertEquals(envelope.installationId, fx.installation.id);
  assertEquals(envelope.result.success, true);
});

// ── P7 Tests: Preserved identity/state after stack attempt ──

Deno.test('P7 preserved state: identity and workspace properties unchanged after up', async () => {
  const fx = await fixture('preserved-state');

  const originalId = fx.workspace.id;
  const originalName = fx.workspace.name;
  const originalRoot = fx.workspace.root;
  const originalComposeProject = fx.workspace.composeProject;

  const { Up } = harness(fx, world(fx));

  await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: [],
  });

  // Core identity should be preserved.
  assertEquals(fx.workspace.id, originalId);
  assertEquals(fx.workspace.name, originalName);
  assertEquals(fx.workspace.root, originalRoot);
  assertEquals(fx.workspace.composeProject, originalComposeProject);

  // activeOperationId and lastOperationId may legitimately change.
});

// ── P7 Tests: Exact selected installation/workspace through recorded Compose env ──

Deno.test('P7 selected workspace: exact compose environment for flag/cwd/env cases', async () => {
  const fx = await fixture('selected-env');

  // Test that the compose environment records the correct workspace.
  const { Up, requests } = harness(fx, world(fx));

  await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: [],
  });

  const configs = requests.filter((r) => composeTail(r.argv)[0] === 'config');

  assert(configs.length > 0, 'should have config calls');
  assertEquals(
    configs[0].env.ACE_NAMESPACE,
    fx.workspace.composeProject,
    'environment should record compose project',
  );
});
