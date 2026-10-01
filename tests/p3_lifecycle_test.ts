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
import { createDown } from '@/stacks/operations/down.ts';
import { createLogs } from '@/stacks/operations/logs.ts';
import { createOpen, resolveOpener } from '@/stacks/operations/open.ts';
import { createStatus } from '@/stacks/operations/status.ts';
import { createStop } from '@/stacks/operations/stop.ts';
import { createUp } from '@/stacks/operations/up.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Installation, Registry, Resource, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const port = 20000;

const manifestYaml = `schemaVersion: 1
project:
  id: lifecycle-fixture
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
  named: Record<string, Record<string, unknown>>;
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

async function fixture(name: string, resources: (composeProject: string) => Resource[] = () => []) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `lifecycle-${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(workspaceRoot, { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });
  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);

  // A named workspace resolves its definition from its own checkout.
  await Deno.writeTextFile(join(workspaceRoot, 'ace.yaml'), manifestYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'compose.yaml'), composeYaml);

  const loaded = await loadProject(manifestPath);
  assert(loaded.success, `fixture manifest must load: ${JSON.stringify(loaded)}`);
  const project = loaded.data;

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'lifecycle-fixture',
    primaryManifest: project.manifestPath,
    primaryRoot: project.root,
    registeredAt: new Date().toISOString(),
  };

  const composeProject = 'ace-lifecycle-fixture-feature-abcd1234';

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
    resources: resources(composeProject),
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
        daemonId: 'daemon-fixture',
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
    'dev.ace.project': 'lifecycle-fixture',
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

const composeValueOptions = new Set([
  '-f',
  '--env-file',
  '--project-directory',
  '--project-name',
  '--profile',
]);

// The Compose arguments after the shared invocation prefix.
function composeTail(argv: string[]): string[] {
  let index = 1;

  while (index < argv.length && composeValueOptions.has(argv[index])) {
    index += 2;
  }

  return argv.slice(index);
}

function missing(id: string): ProcessOutcome {
  return outcome({ exitCode: 1, stderr: `Error response from daemon: No such object: ${id}` });
}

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

    const named = state.named[`${kind}:${id}`];

    return named ? outcome({ stdout: JSON.stringify([named]) }) : missing(id);
  }

  return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
}

function harness(fx: Fixture, state: World, options: StateOptions = {}) {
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
    projectId: 'lifecycle-fixture',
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
    Stop: createStop({ state: store, compose, inspection, trace, signal }),
    Down: createDown({ state: store, compose, docker, inspection, trace, signal }),
    Status: createStatus({ inspection, trace }),
    Logs: createLogs({ state: store, compose, trace }),
    Open: createOpen({ state: store, trace }),
  };
}

function composeTails(requests: ProcessRequest[]): string[][] {
  return requests
    .filter((request) => request.argv[0] === 'compose')
    .map((request) => composeTail(request.argv));
}

const readOnlyCompose = new Set(['config', 'ps', 'logs']);

function assertReadOnly(requests: ProcessRequest[]): void {
  for (const { argv } of requests) {
    if (argv[0] === 'compose') {
      assert(readOnlyCompose.has(composeTail(argv)[0]), `mutating compose call: ${argv.join(' ')}`);
    } else {
      assert(argv[0] === 'ps' || argv[1] === 'inspect', `mutating docker call: ${argv.join(' ')}`);
    }
  }
}

async function journalSteps(fx: Fixture, operationId: string) {
  const replayed = await createState(fx.stateDirectory).replay(operationId);
  assert(replayed.success);

  return replayed.data.map(({ step, target, outcome: result, errors }) => ({
    step,
    target,
    outcome: result,
    errors,
  }));
}

// ── up ─────────────────────────────────────────────────────────────

Deno.test(
  'Stacks.Up starts only the saved roots with one exact argv and reports readiness',
  async () => {
    const fx = await fixture('up');

    const state = world(fx, {
      containers: {
        'cid-web': { service: 'web', status: 'running', health: 'healthy' },
        'cid-store': { service: 'store', status: 'running' },
      },
    });

    const { Up, requests, trace, events } = harness(fx, state);

    const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

    assertEquals(result, {
      success: true,
      errors: [],
      data: {
        roots: ['web', 'store'],
        runtime: ['web', 'store'],
        builds: [],
        services: [
          { service: 'web', containerId: 'cid-web', state: 'ready' },
          { service: 'store', containerId: 'cid-store', state: 'unverified' },
        ],
        readinessUnverified: true,
      },
    });

    const starts = requests.filter((request) => composeTail(request.argv)[0] === 'up');
    assertEquals(starts.length, 1);
    assertEquals(starts[0].argv, [...fx.overlayPrefix, 'up', '-d', 'web', 'store']);

    assertEquals(composeTails(requests), [
      ['config', '--format', 'json'],
      ['config', '--format', 'json'],
      ['up', '-d', 'web', 'store'],
    ]);

    assertEquals(
      requests.filter((request) => request.argv[0] !== 'compose').map((request) => request.argv),
      [
        ['container', 'inspect', `${fx.composeProject}-web-1`],
        ['container', 'inspect', `${fx.composeProject}-store-1`],
        ['volume', 'inspect', `${fx.composeProject}_records`],
        ['network', 'inspect', `${fx.composeProject}_default`],
        ['ps', '--all', '--quiet', '--filter', `label=dev.ace.workspace=${fx.workspace.id}`],
        ['container', 'inspect', 'cid-web'],
        ['container', 'inspect', 'cid-store'],
        ['container', 'inspect', 'cid-web'],
        ['container', 'inspect', 'cid-store'],
      ],
    );

    assertEquals(await journalSteps(fx, trace.invocationId), [
      {
        step: 'verify_definition',
        target: fx.project.manifestPath,
        outcome: 'completed',
        errors: [],
      },
      { step: 'start', target: 'web,store', outcome: 'intent', errors: [] },
      { step: 'start', target: 'web,store', outcome: 'completed', errors: [] },
      { step: 'readiness', target: 'web', outcome: 'ready', errors: [] },
      { step: 'readiness', target: 'store', outcome: 'unverified', errors: [] },
    ]);

    assertEquals(
      events.map((event) => [event.operation, event.event]),
      [
        ['Stacks.Up', 'started'],
        ['Stacks.Up', 'completed'],
      ],
    );
  },
);

Deno.test('Stacks.Up with an explicit root passes only that root to compose up', async () => {
  const fx = await fixture('up-root');
  const { Up, requests } = harness(fx, world(fx));

  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['web'],
  });

  assert(result.success, JSON.stringify(result));
  assertEquals(result.data.runtime, ['web']);
  assertEquals(result.data.services, [
    { service: 'web', containerId: 'cid-web', state: 'unverified' },
  ]);

  assertEquals(composeTails(requests).at(-1), ['up', '-d', 'web']);
});

Deno.test(
  'Stacks.Up refuses with definition_changed when the manifest changed after planning',
  async () => {
    const fx = await fixture('up-hash');
    const { Up, requests, trace } = harness(fx, world(fx));

    await Deno.writeTextFile(
      fx.manifestPath,
      manifestYaml.replace('id: lifecycle-fixture', 'id: lifecycle-fixture\n  description: edited'),
    );

    const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

    assertEquals(result, { success: false, errors: ['definition_changed'] });
    assertEquals(requests.length, 0);

    assertEquals(await journalSteps(fx, trace.invocationId), [
      {
        step: 'verify_definition',
        target: fx.project.manifestPath,
        outcome: 'failed',
        errors: ['definition_changed'],
      },
    ]);
  },
);

Deno.test('Stacks.Up refuses a foreign same-name container and never starts', async () => {
  const fx = await fixture('up-foreign');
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

  const { Up, requests } = harness(fx, state);

  const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

  assertEquals(result, {
    success: false,
    errors: [`foreign_resource_conflict:container:${containerName}`],
  });

  assertEquals(
    composeTails(requests).filter((tail) => tail[0] !== 'config'),
    [],
  );
});

Deno.test(
  'Stacks.Up refuses when a recorded persistent volume is missing instead of recreating it',
  async () => {
    const fx = await fixture('up-volume', (composeProject) => [
      {
        kind: 'volume',
        id: `${composeProject}_records`,
        ownership: 'workspace',
        persistent: true,
        createdByOperation: null,
        state: 'present',
      },
    ]);

    const { Up, requests } = harness(fx, world(fx, { volumes: new Set() }));

    const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

    assertEquals(result, { success: false, errors: ['volume_missing'] });
    assertEquals(
      requests.map((request) => request.argv),
      [['volume', 'inspect', `${fx.composeProject}_records`]],
    );
  },
);

Deno.test('Stacks.Up returns operation_cancelled when compose up is cancelled', async () => {
  const fx = await fixture('up-cancel-start');

  const state = world(fx, {
    onRequest: (request) =>
      composeTail(request.argv)[0] === 'up' && request.argv[0] === 'compose'
        ? outcome({ exitCode: null, cancelled: true })
        : null,
  });

  const { Up, trace } = harness(fx, state);

  const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });

  assertEquals(result, { success: false, errors: ['operation_cancelled'] });
  assertEquals((await journalSteps(fx, trace.invocationId)).at(-1), {
    step: 'start',
    target: 'web,store',
    outcome: 'failed',
    errors: ['operation_cancelled'],
  });
});

Deno.test('Stacks.Up readiness wait honours cancellation', async () => {
  const fx = await fixture('up-cancel-wait');
  let inspections = 0;
  let abort = () => {};

  const state = world(fx, {
    containers: { 'cid-web': { service: 'web', status: 'running', health: 'starting' } },
    onRequest: (request) => {
      if (request.argv[1] === 'inspect' && request.argv[2] === 'cid-web') {
        inspections += 1;

        // First inspection is the ownership listing; abort during the readiness poll.
        if (inspections === 2) {
          abort();
        }
      }

      return null;
    },
  });

  const { Up, controller } = harness(fx, state);
  abort = () => controller.abort();

  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['web'],
    timeoutMs: 60000,
    pollIntervalMs: 10000,
  });

  assertEquals(result, { success: false, errors: ['operation_cancelled'] });
  assertEquals(inspections, 2);
});

Deno.test('Stacks.Up readiness is bounded by its timeout', async () => {
  const fx = await fixture('up-timeout');

  const state = world(fx, {
    containers: { 'cid-web': { service: 'web', status: 'running', health: 'starting' } },
  });

  const { Up } = harness(fx, state);
  const started = performance.now();

  const result = await Up.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['web'],
    timeoutMs: 50,
    pollIntervalMs: 10,
  });

  assertEquals(result, { success: false, errors: ['readiness_timeout'] });
  assert(performance.now() - started < 5000);
});

Deno.test(
  'Stacks.Up shares the workspace lock with creation and reports operation_busy',
  async () => {
    const fx = await fixture('up-busy');

    const lockConfig = {
      lockWaitMs: 300,
      lockBackoffMs: 20,
      heartbeatMs: 1000,
      staleAfterMs: 5000,
    };

    const { Up, requests, state } = harness(fx, world(fx), { lockConfig });
    const key = await workspaceCreationLockKey(fx.installation.id, fx.workspace.name);
    let release = () => {};

    let acquired = () => {};

    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate;
    });

    const held = new Promise<void>((resolveHeld) => {
      acquired = resolveHeld;
    });

    const holder = state.lock(key, 'holder-operation', async () => {
      acquired();
      await gate;

      return succeed(null);
    });

    await held;
    const result = await Up.execute({ project: fx.project, workspace: fx.workspace, services: [] });
    release();
    await holder;

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(requests.length, 0);
  },
);

Deno.test('Stacks.Up requires a persisted workspace', async () => {
  const fx = await fixture('up-default');
  const { Up, requests } = harness(fx, world(fx));

  const result = await Up.execute({ project: fx.project, workspace: null, services: [] });

  assertEquals(result, { success: false, errors: ['workspace_not_found'] });
  assertEquals(requests.length, 0);
});

// ── stop ───────────────────────────────────────────────────────────

Deno.test('Stacks.Stop stops only the selected services', async () => {
  const fx = await fixture('stop');
  const { Stop, requests, trace } = harness(fx, world(fx));

  const result = await Stop.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['web'],
  });

  assertEquals(result, { success: true, errors: [], data: { services: ['web'] } });
  assertEquals(requests.at(-1)?.argv, [...fx.overlayPrefix, 'stop', 'web']);

  assertEquals(composeTails(requests), [
    ['config', '--format', 'json'],
    ['config', '--format', 'json'],
    ['stop', 'web'],
  ]);

  assertEquals(await journalSteps(fx, trace.invocationId), [
    { step: 'stop', target: 'web', outcome: 'intent', errors: [] },
    { step: 'stop', target: 'web', outcome: 'completed', errors: [] },
  ]);
});

Deno.test('Stacks.Stop without services stops the whole workspace stack', async () => {
  const fx = await fixture('stop-all');
  const { Stop, requests } = harness(fx, world(fx));

  const result = await Stop.execute({ project: fx.project, workspace: fx.workspace, services: [] });

  assertEquals(result, { success: true, errors: [], data: { services: ['web', 'store'] } });
  assertEquals(composeTails(requests).at(-1), ['stop']);
});

Deno.test('Stacks.Stop rejects an unknown service without stopping anything', async () => {
  const fx = await fixture('stop-unknown');
  const { Stop, requests } = harness(fx, world(fx));

  const result = await Stop.execute({
    project: fx.project,
    workspace: fx.workspace,
    services: ['nope'],
  });

  assertEquals(result, { success: false, errors: ['service_unknown'] });
  assertReadOnly(requests);
});

Deno.test('Stacks.Stop refuses a foreign container and issues no stop request', async () => {
  const fx = await fixture('stop-foreign');
  const containerName = `${fx.composeProject}-store-1`;

  const state = world(fx, {
    containers: {
      'cid-web': { service: 'web', status: 'running' },
      'cid-store': {
        service: 'store',
        status: 'running',
        labels: { 'com.docker.compose.project': fx.composeProject },
      },
    },
  });

  const { Stop, requests } = harness(fx, state);

  const result = await Stop.execute({ project: fx.project, workspace: fx.workspace, services: [] });

  assertEquals(result, {
    success: false,
    errors: [`foreign_resource_conflict:container:${containerName}`],
  });

  assertEquals(
    composeTails(requests).filter((tail) => tail[0] === 'stop'),
    [],
  );
});

// ── down ───────────────────────────────────────────────────────────

Deno.test(
  'Stacks.Down removes containers and networks and never passes a volume flag',
  async () => {
    const fx = await fixture('down');
    const { Down, requests, trace } = harness(fx, world(fx));

    const result = await Down.execute({ project: fx.project, workspace: fx.workspace });

    assertEquals(result, {
      success: true,
      errors: [],
      data: { preservedVolumes: [`${fx.composeProject}_records`], missingVolumes: [] },
    });

    const removals = requests.filter((request) => composeTail(request.argv)[0] === 'down');
    assertEquals(
      removals.map((request) => request.argv),
      [[...fx.overlayPrefix, 'down', '--remove-orphans']],
    );

    for (const { argv } of requests) {
      assert(!argv.includes('-v'), `volume flag in ${argv.join(' ')}`);
      assert(!argv.includes('--volumes'), `volume flag in ${argv.join(' ')}`);
    }

    assertEquals(await journalSteps(fx, trace.invocationId), [
      { step: 'down', target: fx.composeProject, outcome: 'intent', errors: [] },
      { step: 'down', target: fx.composeProject, outcome: 'completed', errors: [] },
    ]);
  },
);

Deno.test('Stacks.Down diagnoses a missing persistent volume and never recreates it', async () => {
  const fx = await fixture('down-missing');
  const { Down, requests, report } = harness(fx, world(fx, { volumes: new Set() }));

  const result = await Down.execute({ project: fx.project, workspace: fx.workspace });
  const volume = `${fx.composeProject}_records`;

  assertEquals(result, {
    success: true,
    errors: [],
    data: { preservedVolumes: [], missingVolumes: [volume] },
  });

  assertEquals(report.diagnostics, [{ id: 'volume_missing', volume }]);

  assertEquals(composeTails(requests), [
    ['config', '--format', 'json'],
    ['config', '--format', 'json'],
    ['down', '--remove-orphans'],
  ]);

  assertEquals(
    requests.filter((request) => request.argv[0] !== 'compose').map((request) => request.argv),
    [
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${fx.composeProject}`,
      ],
      ['container', 'inspect', 'cid-web'],
      ['container', 'inspect', 'cid-store'],
      [
        'network',
        'ls',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${fx.composeProject}`,
      ],
      ['network', 'inspect', `${fx.composeProject}_default`],
      ['volume', 'inspect', volume],
    ],
  );
});

Deno.test('Stacks.Down refuses a foreign container and issues no down request', async () => {
  const fx = await fixture('down-foreign-container');
  const containerName = `${fx.composeProject}-store-1`;

  const state = world(fx, {
    containers: {
      'cid-web': { service: 'web', status: 'running' },
      'cid-store': {
        service: 'store',
        status: 'running',
        labels: { 'com.docker.compose.project': fx.composeProject },
      },
    },
  });

  const { Down, requests } = harness(fx, state);

  const result = await Down.execute({ project: fx.project, workspace: fx.workspace });

  assertEquals(result, {
    success: false,
    errors: [`foreign_resource_conflict:container:${containerName}`],
  });

  assertEquals(
    composeTails(requests).filter((tail) => tail[0] === 'down'),
    [],
  );
});

Deno.test('Stacks.Down refuses a foreign network and issues no down request', async () => {
  const fx = await fixture('down-foreign-network');
  const networkName = `${fx.composeProject}_default`;

  const state = world(fx, {
    networks: { [networkName]: { labels: { 'com.docker.compose.project': fx.composeProject } } },
  });

  const { Down, requests } = harness(fx, state);

  const result = await Down.execute({ project: fx.project, workspace: fx.workspace });

  assertEquals(result, {
    success: false,
    errors: [`foreign_resource_conflict:network:${networkName}`],
  });

  assertEquals(
    composeTails(requests).filter((tail) => tail[0] === 'down'),
    [],
  );
});

Deno.test(
  'Stacks.Stop and Stacks.Down still act on our own labelled resources with the exact argv',
  async () => {
    const fx = await fixture('lifecycle-owned');
    const { Stop, requests: stopRequests } = harness(fx, world(fx));

    const stopped = await Stop.execute({
      project: fx.project,
      workspace: fx.workspace,
      services: ['web'],
    });

    assertEquals(stopped, { success: true, errors: [], data: { services: ['web'] } });
    assertEquals(stopRequests.at(-1)?.argv, [...fx.overlayPrefix, 'stop', 'web']);

    const { Down, requests: downRequests } = harness(fx, world(fx));
    const down = await Down.execute({ project: fx.project, workspace: fx.workspace });

    assertEquals(down, {
      success: true,
      errors: [],
      data: { preservedVolumes: [`${fx.composeProject}_records`], missingVolumes: [] },
    });

    assertEquals(
      downRequests.filter((request) => composeTail(request.argv)[0] === 'down').map((r) => r.argv),
      [[...fx.overlayPrefix, 'down', '--remove-orphans']],
    );
  },
);

// ── status ─────────────────────────────────────────────────────────

Deno.test('Stacks.Status is read-only label inspection', async () => {
  const fx = await fixture('status');

  const state = world(fx, {
    containers: {
      'cid-web': { service: 'web', status: 'running', health: 'unhealthy' },
      'cid-foreign': {
        service: 'web',
        status: 'running',
        labels: { 'dev.ace.workspace': fx.workspace.id },
      },
    },
  });

  const { Status, requests, events } = harness(fx, state);

  const result = await Status.execute({ project: fx.project, workspace: fx.workspace });

  assertEquals(result, {
    success: true,
    errors: [],
    data: {
      services: [
        { service: 'web', containerId: 'cid-web', state: 'unhealthy', exitCode: 0 },
        { service: 'store', containerId: null, state: 'absent', exitCode: null },
      ],
    },
  });

  assertEquals(
    requests.map((request) => request.argv),
    [
      ['ps', '--all', '--quiet', '--filter', `label=dev.ace.workspace=${fx.workspace.id}`],
      ['container', 'inspect', 'cid-web'],
      ['container', 'inspect', 'cid-foreign'],
    ],
  );

  assertReadOnly(requests);

  assertEquals(
    events.map((event) => [event.operation, event.event]),
    [
      ['Stacks.Status', 'started'],
      ['Stacks.Status', 'completed'],
    ],
  );
});

// ── logs ───────────────────────────────────────────────────────────

Deno.test('Stacks.Logs is finite by default and issues no mutating verbs', async () => {
  const fx = await fixture('logs');
  const { Logs, requests } = harness(fx, world(fx));

  const result = await Logs.execute({
    project: fx.project,
    workspace: fx.workspace,
    service: 'web',
    follow: false,
    tail: 200,
  });

  assertEquals(result, {
    success: true,
    errors: [],
    data: { service: 'web', follow: false, tail: 200, truncated: false },
  });

  assertEquals(requests.at(-1)?.argv, [...fx.basePrefix, 'logs', '--tail', '200', 'web']);
  assertEquals(requests.at(-1)?.output, 'stream');

  assertEquals(composeTails(requests), [
    ['config', '--format', 'json'],
    ['logs', '--tail', '200', 'web'],
  ]);

  assertReadOnly(requests);
});

Deno.test('Stacks.Logs follow mode stops on the AbortSignal with operation_cancelled', async () => {
  const fx = await fixture('logs-follow');
  let followSignal: AbortSignal | null = null;
  const state = world(fx);
  const { Logs, requests, controller } = harness(fx, state);

  state.onRequest = (request) => {
    if (composeTail(request.argv)[0] === 'logs') {
      followSignal = request.signal;
      controller.abort();

      return outcome({ exitCode: null, cancelled: request.signal.aborted });
    }

    return null;
  };

  const result = await Logs.execute({
    project: fx.project,
    workspace: fx.workspace,
    service: null,
    follow: true,
    tail: 20,
  });

  assertEquals(result, { success: false, errors: ['operation_cancelled'] });
  assertEquals(followSignal, controller.signal);
  assertEquals(requests.at(-1)?.argv, [...fx.basePrefix, 'logs', '--follow', '--tail', '20']);
  assert((requests.at(-1)?.timeoutMs ?? 0) > 120000, 'follow must not use the finite timeout');
  assertReadOnly(requests);
});

Deno.test('Stacks.Logs rejects an unknown service', async () => {
  const fx = await fixture('logs-unknown');
  const { Logs, requests } = harness(fx, world(fx));

  const result = await Logs.execute({
    project: fx.project,
    workspace: fx.workspace,
    service: 'nope',
    follow: false,
    tail: 200,
  });

  assertEquals(result, { success: false, errors: ['service_unknown'] });
  assertEquals(composeTails(requests), [['config', '--format', 'json']]);
});

// ── open ───────────────────────────────────────────────────────────

Deno.test('Stacks.Open resolves the endpoint URL from reservations without Docker', async () => {
  const fx = await fixture('open');
  const { Open, requests } = harness(fx, world(fx));

  const named = await Open.execute({
    project: fx.project,
    workspace: fx.workspace,
    endpoint: 'web',
  });

  const fallback = await Open.execute({
    project: fx.project,
    workspace: fx.workspace,
    endpoint: null,
  });

  const unknown = await Open.execute({
    project: fx.project,
    workspace: fx.workspace,
    endpoint: 'db',
  });

  const expected = { endpoint: 'web', url: `http://127.0.0.1:${port}/` };
  assertEquals(named, { success: true, errors: [], data: expected });
  assertEquals(fallback, { success: true, errors: [], data: expected });
  assertEquals(unknown, { success: false, errors: ['endpoint_unknown'] });
  assertEquals(requests.length, 0);
});

// ── CLI wiring ─────────────────────────────────────────────────────

async function cli(fx: Fixture, args: string[], state: World = world(fx)) {
  const requests: ProcessRequest[] = [];
  let stdout = '';

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);

      return Promise.resolve(succeed(respond(fx, state, request)));
    },
  };

  const code = await runCli({
    args,
    cwd: fx.workspace.root,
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

Deno.test('ace open --print prints only the endpoint URL', async () => {
  const fx = await fixture('cli-open');

  const { code, stdout, requests } = await cli(fx, ['open', 'web', '--print']);

  assertEquals(code, 0);
  assertEquals(stdout, `http://127.0.0.1:${port}/\n`);
  assertEquals(requests.length, 0);
});

Deno.test('ace open --print --json uses the envelope', async () => {
  const fx = await fixture('cli-open-json');

  const { code, stdout } = await cli(fx, ['open', '--print', '--json']);
  const envelope = JSON.parse(stdout);

  assertEquals(code, 0);
  assertEquals(envelope.operation, 'Stacks.Open');
  assertEquals(envelope.workspace, 'feature');
  assertEquals(envelope.installationId, fx.installation.id);
  assertEquals(envelope.result, {
    success: true,
    errors: [],
    data: { endpoint: 'web', url: `http://127.0.0.1:${port}/` },
  });
});

Deno.test('ace open without --print launches the platform opener with the URL', async () => {
  const fx = await fixture('cli-open-browser');
  const opener = resolveOpener();
  const state = world(fx);

  assert(opener, 'the test host must be macOS or Linux');
  state.onRequest = (request) => (request.executable === opener.executable ? outcome() : null);

  const { code, stdout, requests } = await cli(fx, ['open', 'web', '--json'], state);

  assertEquals(code, 0);
  assertEquals(JSON.parse(stdout).result, {
    success: true,
    errors: [],
    data: { endpoint: 'web', url: `http://127.0.0.1:${port}/` },
  });

  assertEquals(
    requests.map(({ executable, argv, env }) => ({ executable, argv, env })),
    [{ ...opener, argv: [`http://127.0.0.1:${port}/`] }],
  );
});

Deno.test('ace stack down --json runs Stacks.Down through the envelope', async () => {
  const fx = await fixture('cli-down');

  const { code, stdout, requests } = await cli(fx, ['stack', 'down', '--json']);
  const envelope = JSON.parse(stdout);

  assertEquals(code, 0);
  assertEquals(envelope.schemaVersion, 1);
  assertEquals(envelope.operation, 'Stacks.Down');
  assertEquals(envelope.projectId, 'lifecycle-fixture');
  assertEquals(envelope.result.success, true);
  assertEquals(composeTails(requests).at(-1), ['down', '--remove-orphans']);
});

Deno.test('ace stack up web --json starts that root', async () => {
  const fx = await fixture('cli-up');

  const { code, stdout, requests } = await cli(fx, ['stack', 'up', 'web', '--json']);
  const envelope = JSON.parse(stdout);

  assertEquals(code, 0, stdout);
  assertEquals(envelope.operation, 'Stacks.Up');
  assertEquals(envelope.result.data.roots, ['web']);
  assertEquals(envelope.report.readinessUnverified, true);
  assertEquals(composeTails(requests).at(-1), ['up', '-d', 'web']);
});

Deno.test('ace stack stop, status and logs map to their operations', async () => {
  const fx = await fixture('cli-verbs');

  const stop = await cli(fx, ['stack', 'stop', 'store', '--json']);
  assertEquals(stop.code, 0);
  assertEquals(JSON.parse(stop.stdout).operation, 'Stacks.Stop');
  assertEquals(composeTails(stop.requests).at(-1), ['stop', 'store']);

  const status = await cli(fx, ['stack', 'status', '--json']);
  assertEquals(status.code, 0);
  assertEquals(JSON.parse(status.stdout).operation, 'Stacks.Status');
  assertReadOnly(status.requests);

  const logs = await cli(fx, ['stack', 'logs', 'web', '--tail', '5', '--json']);
  assertEquals(logs.code, 0);
  assertEquals(JSON.parse(logs.stdout).operation, 'Stacks.Logs');
  assertEquals(composeTails(logs.requests).at(-1), ['logs', '--tail', '5', 'web']);
  assertReadOnly(logs.requests);

  const follow = await cli(fx, ['stack', 'logs', '--follow', '--json']);
  assertEquals(follow.code, 0);
  assertEquals(composeTails(follow.requests).at(-1), ['logs', '--follow', '--tail', '200']);
});

Deno.test('ace rejects lifecycle flags outside their commands', async () => {
  const fx = await fixture('cli-flags');

  const printOnStatus = await cli(fx, ['stack', 'status', '--print', '--json']);
  const followOnDown = await cli(fx, ['stack', 'down', '--follow', '--json']);
  const badTail = await cli(fx, ['stack', 'logs', '--tail', 'ten', '--json']);

  for (const run of [printOnStatus, followOnDown, badTail]) {
    assertEquals(run.code, 2);
    assertEquals(JSON.parse(run.stdout).result, { success: false, errors: ['arguments_invalid'] });
    assertEquals(run.requests.length, 0);
  }
});
