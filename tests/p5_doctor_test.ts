import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { runDoctor } from '@/cli/doctor.ts';
import { runRefresh } from '@/cli/refresh.ts';
import { parseArguments, type Arguments } from '@/cli/arguments.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { createState, type ProcessProbe } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { aceVersion, createDoctor } from '@/diagnostics/operations/doctor.ts';
import { createRefresh } from '@/workspaces/operations/refresh.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

const testRoot = '/private/tmp/ace-tests';
const daemonId = 'daemon-fixture';

const manifestYaml = `schemaVersion: 1
project:
  id: doctor-fixture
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

// The refreshed definition declares one more port; the existing web port must not move.
const refreshedManifestYaml = `${manifestYaml}  admin:
    service: web
    port: admin
    scheme: http
    path: /admin
`.replace(
  'endpoints:',
  `  admin:
    service: web
    target: 81
    variable: ACE_PORT_ADMIN
endpoints:`,
);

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

const refreshedComposeYaml = composeYaml.replace(
  `      - "127.0.0.1:\${ACE_PORT_WEB}:80"\n`,
  `      - "127.0.0.1:\${ACE_PORT_WEB}:80"\n      - "127.0.0.1:\${ACE_PORT_ADMIN}:81"\n`,
);

type FakeContainer = {
  service: string;
  status: string;
  labels?: Record<string, string>;
  bindings?: Record<string, { HostIp: string; HostPort: string }[]>;
};

type World = {
  containers: Record<string, FakeContainer>;
  volumes: Record<string, Record<string, string>>;
  networks: Record<string, Record<string, string>>;
  dockerAvailable: boolean;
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

async function fixture(name: string) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: `p5-doctor-${name}-` });
  const projectRoot = join(root, 'project');
  const workspaceRoot = join(root, 'workspace');
  const stateDirectory = join(root, 'state');
  await Deno.mkdir(projectRoot, { recursive: true });
  await Deno.mkdir(join(workspaceRoot, '.ace'), { recursive: true });
  await Deno.mkdir(join(workspaceRoot, 'src'), { recursive: true });
  await Deno.mkdir(stateDirectory, { recursive: true });
  const manifestPath = join(projectRoot, 'ace.yaml');
  await Deno.writeTextFile(manifestPath, manifestYaml);
  await Deno.writeTextFile(join(projectRoot, 'compose.yaml'), composeYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'ace.yaml'), manifestYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'compose.yaml'), composeYaml);
  await Deno.writeTextFile(join(workspaceRoot, 'src', 'main.ts'), 'export const kept = true;\n');

  const primary = await loadProject(manifestPath);
  assert(primary.success, `fixture manifest must load: ${JSON.stringify(primary)}`);

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'doctor-fixture',
    primaryManifest: primary.data.manifestPath,
    primaryRoot: primary.data.root,
    registeredAt: new Date().toISOString(),
  };

  const composeProject = 'ace-doctor-fixture-feature-abcd1234';
  const workspaceId = crypto.randomUUID();
  const markerPath = join(workspaceRoot, '.ace', 'workspace.json');
  const worktreePath = join(workspaceRoot, 'src');

  const workspace: Workspace = {
    id: workspaceId,
    installationId: installation.id,
    name: 'feature',
    root: await Deno.realPath(workspaceRoot),
    composeProject,
    selectedServices: ['web', 'store'],
    profiles: [],
    repositories: {},
    definitionHash: '',
    state: 'ready',
    resources: [
      {
        kind: 'worktree',
        id: await Deno.realPath(worktreePath),
        ownership: 'workspace',
        persistent: false,
        createdByOperation: 'op-create',
        state: 'present',
      },
      {
        kind: 'file',
        id: join(await Deno.realPath(workspaceRoot), '.ace', 'workspace.json'),
        ownership: 'workspace',
        persistent: false,
        createdByOperation: 'op-create',
        state: 'present',
      },
      {
        kind: 'volume',
        id: `${composeProject}_records`,
        ownership: 'workspace',
        persistent: true,
        createdByOperation: 'op-up',
        state: 'present',
      },
    ],
    activeOperationId: null,
    lastOperationId: 'op-up',
  };

  await Deno.writeTextFile(
    markerPath,
    JSON.stringify({ schemaVersion: 1, installationId: installation.id, workspaceId }),
  );

  const loaded = await loadProject(join(workspace.root, 'ace.yaml'));
  assert(loaded.success);
  workspace.definitionHash = loaded.data.hash;

  const registry: Registry = {
    schemaVersion: 1,
    revision: 1,
    installations: { [installation.id]: installation },
    workspaces: { [workspace.id]: workspace },
    reservations: [
      {
        daemonId,
        host: '127.0.0.1',
        port: 20000,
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
    'dev.ace.project': 'doctor-fixture',
  };

  return {
    root,
    stateDirectory,
    installation,
    workspace,
    workspaceRoot: workspace.root,
    markerPath,
    composeProject,
    ownership,
    project: loaded.data,
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function world(fx: Fixture, overrides: Partial<World> = {}): World {
  return {
    containers: {
      cidweb000001: {
        service: 'web',
        status: 'running',
        bindings: { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '20000' }] },
      },
      cidstore0001: { service: 'store', status: 'exited' },
    },
    volumes: { [`${fx.composeProject}_records`]: fx.ownership },
    networks: { [`${fx.composeProject}_default`]: fx.ownership },
    dockerAvailable: true,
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

// Normalized model: published ports come from the invocation's own port variables.
function composeModel(fx: Fixture, env: Record<string, string>) {
  const webPorts = [
    { target: 80, published: env.ACE_PORT_WEB, host_ip: '127.0.0.1', protocol: 'tcp' },
    ...(env.ACE_PORT_ADMIN
      ? [{ target: 81, published: env.ACE_PORT_ADMIN, host_ip: '127.0.0.1', protocol: 'tcp' }]
      : []),
  ];

  return {
    services: {
      web: {
        image: 'nginx@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236',
        ports: webPorts,
      },
      store: {
        image: 'busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e',
        volumes: [{ type: 'volume', source: 'records', target: '/data' }],
      },
    },
    volumes: { records: { name: `${fx.composeProject}_records` } },
    networks: { default: { name: `${fx.composeProject}_default` } },
  };
}

function lines(values: string[]): string {
  return values.length ? `${values.join('\n')}\n` : '';
}

const unavailable = outcome({
  exitCode: 1,
  stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.',
});

// Answers every command doctor and refresh issue; anything else is recorded as unexpected.
function respond(fx: Fixture, state: World, request: ProcessRequest): ProcessOutcome | null {
  const { executable, argv } = request;

  if (executable === 'git') {
    return argv.join(' ') === '--version' ? outcome({ stdout: 'git version 2.50.1\n' }) : null;
  }

  if (executable !== 'docker') {
    return null;
  }

  if (!state.dockerAvailable) {
    return unavailable;
  }

  const joined = argv.join(' ');

  if (joined === 'version --format {{.Server.Version}}') {
    return outcome({ stdout: '29.4.0\n' });
  }

  if (joined === 'compose version --short') {
    return outcome({ stdout: '2.40.0\n' });
  }

  if (joined === 'context inspect') {
    return outcome({
      stdout: JSON.stringify([{ Endpoints: { docker: { Host: 'unix:///var/run/docker.sock' } } }]),
    });
  }

  if (joined === 'info --format {{.ID}}') {
    return outcome({ stdout: `${daemonId}\n` });
  }

  if (argv[0] === 'compose') {
    const tail = composeTail(argv);

    return tail.join(' ') === 'config --format json'
      ? outcome({ stdout: JSON.stringify(composeModel(fx, request.env)) })
      : null;
  }

  const projectFilter = `label=com.docker.compose.project=${fx.composeProject}`;

  if (joined === `ps --all --quiet --filter ${projectFilter}`) {
    return outcome({ stdout: lines(Object.keys(state.containers)) });
  }

  if (joined === `ps --all --quiet --filter label=dev.ace.workspace=${fx.workspace.id}`) {
    return outcome({ stdout: lines(Object.keys(state.containers)) });
  }

  if (joined === 'ps --all --quiet --no-trunc') {
    return outcome({ stdout: '' });
  }

  if (joined === `volume ls --quiet --filter ${projectFilter}`) {
    return outcome({ stdout: lines(Object.keys(state.volumes)) });
  }

  if (joined === `network ls --quiet --filter ${projectFilter}`) {
    return outcome({ stdout: lines(Object.keys(state.networks)) });
  }

  if (argv.length === 3 && argv[1] === 'inspect') {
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
                'com.docker.compose.project': fx.composeProject,
                'com.docker.compose.service': container.service,
              },
            },
            State: { Status: container.status, ExitCode: 0 },
            HostConfig: { PortBindings: container.bindings ?? {} },
          },
        ]),
      });
    }

    const labels =
      (kind === 'volume' && state.volumes[id]) || (kind === 'network' && state.networks[id]);

    if (labels) {
      return outcome({ stdout: JSON.stringify([{ Name: id, Labels: labels }]) });
    }

    return outcome({ exitCode: 1, stderr: `Error response from daemon: No such object: ${id}` });
  }

  return null;
}

function harness(fx: Fixture, state: World) {
  const controller = new AbortController();
  const requests: ProcessRequest[] = [];
  const unexpected: string[] = [];
  const events: Record<string, unknown>[] = [];
  const report: Record<string, unknown> = {};

  const runner: ProcessRunner = {
    run(request) {
      requests.push(request);
      const answered = respond(fx, state, request);

      if (!answered) {
        unexpected.push(`${request.executable} ${request.argv.join(' ')}`);
      }

      return Promise.resolve(
        succeed(answered ?? outcome({ exitCode: 125, stderr: 'unexpected call' })),
      );
    },
  };

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: 'doctor-fixture',
    workspaceId: fx.workspace.id,
    report,
    emit: (event) => events.push(event),
    output: () => {},
  };

  return {
    controller,
    signal: controller.signal,
    requests,
    unexpected,
    events,
    report,
    trace,
    runner,
  };
}

// Every command doctor may issue is a read: versions, config, ps listings, ls and inspect.
function assertReadOnly(requests: ProcessRequest[]): void {
  for (const { executable, argv } of requests) {
    const joined = `${executable} ${argv.join(' ')}`;

    if (executable === 'git') {
      assertEquals(argv, ['--version'], joined);
    } else if (argv[0] === 'compose') {
      const tail = composeTail(argv);
      assert(['config', 'version'].includes(tail[0]), `mutating compose call: ${joined}`);
    } else {
      const readVerb =
        argv[0] === 'version' ||
        argv[0] === 'info' ||
        (argv[0] === 'ps' && argv.includes('--quiet')) ||
        (['container', 'volume', 'network', 'context'].includes(argv[0]) &&
          ['inspect', 'ls'].includes(argv[1]));

      assert(readVerb, `mutating docker call: ${joined}`);
    }

    for (const verb of ['up', 'start', 'restart', 'stop', 'down', 'rm', 'create', 'run', 'prune']) {
      assert(!argv.includes(verb), `mutating verb ${verb}: ${joined}`);
    }
  }
}

async function snapshot(path: string): Promise<string[]> {
  const entries: string[] = [];

  for await (const entry of Deno.readDir(path)) {
    entries.push(entry.name);
  }

  return entries.sort();
}

function doctorInput(args: string[] = ['doctor']): Arguments {
  const parsed = parseArguments(args);
  assert(parsed.success);

  return parsed.data;
}

const alwaysFree = () => Promise.resolve(true);
const aliveProbe: ProcessProbe = () => Promise.resolve('alive');

// ── doctor ─────────────────────────────────────────────────────────

Deno.test(
  'ace doctor from an explicit cwd reports exact versions and no findings for a healthy workspace',
  async () => {
    const fx = await fixture('healthy');
    const state = world(fx);
    const h = harness(fx, state);
    const registryBefore = await Deno.readTextFile(join(fx.stateDirectory, 'registry.json'));

    const result = await runDoctor({
      input: doctorInput(),
      cwd: join(fx.workspaceRoot, 'src'),
      environment: {},
      state: createState(fx.stateDirectory),
      trace: h.trace,
      runner: h.runner,
      signal: h.signal,
      // Our own running web container holds 20000, so a probe of it finds a listener.
      available: (port) => Promise.resolve(port !== 20000),
      processProbe: aliveProbe,
    });

    assert(result.success, JSON.stringify(result));

    assertEquals(result.data, {
      versions: {
        ace: aceVersion,
        deno: Deno.version.deno,
        docker: '29.4.0',
        compose: '2.40.0',
        git: '2.50.1',
      },
      workspace: 'feature',
      services: [
        { service: 'web', state: 'running' },
        { service: 'store', state: 'exited' },
      ],
      findings: [],
    });

    assertEquals(h.unexpected, []);
    assertReadOnly(h.requests);
    assertEquals(await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')), registryBefore);
    assertEquals(await snapshot(fx.stateDirectory), ['registry.json']);
    assertEquals(
      h.events.map((event) => [event.operation, event.event]),
      [
        ['Diagnostics.Doctor', 'started'],
        ['Diagnostics.Doctor', 'completed'],
      ],
    );
  },
);

Deno.test(
  'Diagnostics.Doctor reports exact expected-versus-observed findings without mutating anything',
  async () => {
    const fx = await fixture('broken');
    const foreignNetwork = `${fx.composeProject}_default`;

    const state = world(fx, {
      // Stopped services stay stopped: doctor never starts them.
      containers: {
        cidweb000001: { service: 'web', status: 'exited' },
        cidstore0001: { service: 'store', status: 'exited' },
      },
      volumes: {},
      networks: { [foreignNetwork]: { 'dev.ace.workspace': 'someone-else' } },
    });

    // Marker names another workspace.
    const strangerId = crypto.randomUUID();

    await Deno.writeTextFile(
      fx.markerPath,
      JSON.stringify({
        schemaVersion: 1,
        installationId: fx.installation.id,
        workspaceId: strangerId,
      }),
    );

    // The recorded worktree resource is gone; a recorded repository checkout is gone too.
    await Deno.remove(join(fx.workspaceRoot, 'src'), { recursive: true });
    const registryPath = join(fx.stateDirectory, 'registry.json');
    const registry = JSON.parse(await Deno.readTextFile(registryPath)) as Registry;
    const missingCheckout = join(fx.workspaceRoot, 'api');

    registry.workspaces[fx.workspace.id].repositories = {
      api: {
        primaryPath: join(fx.root, 'project', 'api'),
        workspacePath: missingCheckout,
        branch: 'feature',
        baseCommit: 'abc123',
      },
    };

    await Deno.writeTextFile(registryPath, JSON.stringify(registry));

    // A definition edit after provisioning.
    await Deno.writeTextFile(
      join(fx.workspaceRoot, 'compose.yaml'),
      `${composeYaml}# edited after provisioning\n`,
    );

    // One stale lock of a dead process and one live lock that must not be reported.
    const staleLock = join(fx.stateDirectory, 'locks', 'workspace-stale');
    const liveLock = join(fx.stateDirectory, 'locks', 'workspace-live');
    const old = new Date(Date.now() - 120_000).toISOString();
    await Deno.mkdir(staleLock, { recursive: true });
    await Deno.mkdir(liveLock, { recursive: true });

    await Deno.writeTextFile(
      join(staleLock, 'owner.json'),
      JSON.stringify({
        host: Deno.hostname(),
        pid: 999999,
        processStart: 'Thu Sep 24 10:00:00 2026',
        operationId: 'op-crashed',
        token: crypto.randomUUID(),
        acquiredAt: old,
        heartbeatAt: old,
      }),
    );

    await Deno.writeTextFile(
      join(liveLock, 'owner.json'),
      JSON.stringify({
        host: Deno.hostname(),
        pid: Deno.pid,
        processStart: null,
        operationId: 'op-live',
        token: crypto.randomUUID(),
        acquiredAt: new Date().toISOString(),
        heartbeatAt: new Date().toISOString(),
      }),
    );

    const loaded = await loadProject(join(fx.workspaceRoot, 'ace.yaml'));
    assert(loaded.success);
    const h = harness(fx, state);
    const registryBefore = await Deno.readTextFile(registryPath);
    const probed: number[] = [];

    const store = createState(fx.stateDirectory);
    const docker = createDocker({ runner: h.runner, signal: h.signal });

    const Doctor = createDoctor({
      state: store,
      compose: createCompose({
        runner: h.runner,
        signal: h.signal,
        stateDirectory: fx.stateDirectory,
        trace: h.trace,
      }),
      docker,
      inspection: createDockerInspection({ docker, signal: h.signal }),
      runner: h.runner,
      trace: h.trace,
      signal: h.signal,
      // The web port has an unrelated listener; nothing of ours publishes it.
      available: (port) => Promise.resolve(port !== 20000),
      processProbe: (pid) => {
        probed.push(pid);

        return Promise.resolve(pid === 999999 ? 'absent' : 'alive');
      },
    });

    const workspace = registry.workspaces[fx.workspace.id];

    const result = await Doctor.execute({
      installation: fx.installation,
      project: loaded.data,
      workspace,
      resolution: [],
    });

    assert(result.success, JSON.stringify(result));

    assertEquals(result.data.findings, [
      {
        id: 'definition_changed',
        subject: join(fx.workspaceRoot, 'ace.yaml'),
        expected: fx.workspace.definitionHash,
        observed: loaded.data.hash,
        recommendation: {
          strategy: 'refresh',
          argv: ['workspace', 'refresh'],
          message: 'The definition changed since provisioning; refresh the workspace to apply.',
        },
      },
      {
        id: 'lock_stale',
        subject: 'workspace-stale',
        expected: 'live owner',
        observed: `pid 999999 on ${Deno.hostname()} absent (operation op-crashed)`,
        recommendation: {
          strategy: 'recover',
          argv: ['recover', '--workspace'],
          message: 'A stale lock blocks operations; recover the workspace to reclaim it.',
        },
      },
      {
        id: 'marker_mismatch',
        subject: join(fx.workspaceRoot, '.ace', 'workspace.json'),
        expected: `${fx.installation.id}/${fx.workspace.id}`,
        observed: `${fx.installation.id}/${strangerId}`,
        recommendation: {
          strategy: 'manual_action',
          message: 'The workspace marker points to a different workspace; verify and reallocate.',
        },
      },
      {
        id: 'port_in_use',
        subject: 'web',
        expected: `127.0.0.1:20000/tcp free or published by ${fx.composeProject}`,
        observed: '127.0.0.1:20000/tcp bound by another listener',
        recommendation: {
          strategy: 'refresh',
          argv: ['workspace', 'refresh', '--reallocate-ports'],
          message: 'The allocated port is in use; refresh with reallocation to resolve.',
        },
      },
      {
        id: 'resource_foreign',
        subject: `network:${foreignNetwork}`,
        expected: `dev.ace.workspace=${fx.workspace.id}`,
        observed: 'dev.ace.workspace=someone-else',
        recommendation: {
          strategy: 'manual_action',
          message: 'A Docker object is not owned by this workspace; remove or rename it.',
        },
      },
      {
        id: 'resource_missing',
        subject: `worktree:${join(fx.workspaceRoot, 'src')}`,
        expected: 'present',
        observed: 'absent',
        recommendation: {
          strategy: 'manual_action',
          message: 'A declared resource is absent; verify its existence and ownership.',
        },
      },
      {
        id: 'volume_missing',
        subject: `${fx.composeProject}_records`,
        expected: 'present',
        observed: 'absent',
        recommendation: {
          strategy: 'no_repair',
          message: 'A persistent volume is missing; Ace will not recreate it empty.',
        },
      },
      {
        id: 'worktree_missing',
        subject: 'api',
        expected: missingCheckout,
        observed: 'absent',
        recommendation: {
          strategy: 'manual_action',
          message: 'A declared worktree checkout is absent; verify the repository and re-checkout.',
        },
      },
    ]);

    assertEquals(result.data.services, [
      { service: 'web', state: 'exited' },
      { service: 'store', state: 'exited' },
    ]);

    assertEquals(probed, [999999]);
    assertEquals(h.unexpected, []);
    assertReadOnly(h.requests);
    assertEquals(await Deno.readTextFile(registryPath), registryBefore);
    assertEquals(await snapshot(fx.stateDirectory), ['locks', 'registry.json']);
    assertEquals(await snapshot(join(fx.stateDirectory, 'locks')), [
      'workspace-live',
      'workspace-stale',
    ]);
  },
);

Deno.test(
  'Diagnostics.Doctor reports an unavailable Docker daemon and skips every Docker check',
  async () => {
    const fx = await fixture('nodocker');
    const h = harness(fx, world(fx, { dockerAvailable: false }));

    const result = await runDoctor({
      input: doctorInput(['doctor', '-w', 'feature']),
      cwd: fx.root,
      environment: {},
      state: createState(fx.stateDirectory),
      trace: h.trace,
      runner: h.runner,
      signal: h.signal,
      available: alwaysFree,
      processProbe: aliveProbe,
    });

    // Without a cwd project, the explicit -w alone cannot select an installation.
    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.versions.docker, null);
    assertEquals(result.data.versions.compose, null);
    assertEquals(result.data.versions.git, '2.50.1');

    assertEquals(result.data.findings, [
      {
        id: 'compose_unavailable',
        subject: 'compose',
        expected: 'available',
        observed: 'unavailable',
        recommendation: {
          strategy: 'manual_action',
          message: 'Docker Compose is not available; install Docker Compose.',
        },
      },
      {
        id: 'docker_unavailable',
        subject: 'docker',
        expected: 'available',
        observed: 'unavailable',
        recommendation: {
          strategy: 'manual_action',
          message: 'Docker is not available; install or start the Docker daemon.',
        },
      },
      {
        id: 'project_unresolved',
        subject: fx.root,
        expected: 'registered project',
        observed: 'project_required',
        recommendation: {
          strategy: 'manual_action',
          message: 'No registered project resolves this directory; register a manifest.',
        },
      },
    ]);

    assertEquals(
      h.requests.map((request) => `${request.executable} ${request.argv.join(' ')}`),
      [
        'docker version --format {{.Server.Version}}',
        'docker compose version --short',
        'git --version',
      ],
    );
  },
);

// ── refresh ────────────────────────────────────────────────────────

function refreshHarness(
  fx: Fixture,
  state: World,
  available: (port: number) => Promise<boolean> = alwaysFree,
) {
  const h = harness(fx, state);
  const store = createState(fx.stateDirectory);
  const docker = createDocker({ runner: h.runner, signal: h.signal });

  const Refresh = createRefresh({
    state: store,
    compose: createCompose({
      runner: h.runner,
      signal: h.signal,
      stateDirectory: fx.stateDirectory,
      trace: h.trace,
    }),
    inspection: createDockerInspection({ docker, signal: h.signal }),
    inspectHost: () => Promise.resolve(succeed({ daemonId, local: true, bindings: [] })),
    available,
    trace: h.trace,
    signal: h.signal,
  });

  return { ...h, Refresh, store };
}

async function refreshedProject(fx: Fixture) {
  await Deno.writeTextFile(join(fx.workspaceRoot, 'ace.yaml'), refreshedManifestYaml);
  await Deno.writeTextFile(join(fx.workspaceRoot, 'compose.yaml'), refreshedComposeYaml);
  const loaded = await loadProject(join(fx.workspaceRoot, 'ace.yaml'));
  assert(loaded.success, JSON.stringify(loaded));

  return loaded.data;
}

Deno.test(
  'Workspaces.Refresh previews a definition change without writing state or touching Docker',
  async () => {
    const fx = await fixture('refresh-preview');
    const project = await refreshedProject(fx);
    const { Refresh, requests, unexpected } = refreshHarness(fx, world(fx));
    const registryPath = join(fx.stateDirectory, 'registry.json');
    const before = await Deno.readTextFile(registryPath);

    const result = await Refresh.execute({
      project,
      workspace: fx.workspace,
      reallocatePorts: false,
      apply: false,
    });

    assertEquals(result, {
      success: true,
      errors: [],
      data: {
        applied: false,
        definition: {
          recorded: fx.workspace.definitionHash,
          current: project.hash,
          changed: true,
        },
        ports: [{ key: 'admin', from: null, to: 20001 }],
        endpoints: [{ key: 'admin', from: null, to: 'http://127.0.0.1:20001/admin' }],
        running: ['web'],
        requiresUp: true,
        preserved: {
          volumes: [`${fx.composeProject}_records`],
          worktrees: [join(fx.workspaceRoot, 'src')],
        },
      },
    });

    assertEquals(await Deno.readTextFile(registryPath), before);
    assertEquals(unexpected, []);
    assertReadOnly(requests);
  },
);

Deno.test(
  'Workspaces.Refresh --yes records the new definition and ports and keeps volumes and the worktree',
  async () => {
    const fx = await fixture('refresh-apply');
    const project = await refreshedProject(fx);
    const { Refresh, requests, unexpected, trace } = refreshHarness(fx, world(fx));

    const result = await Refresh.execute({
      project,
      workspace: fx.workspace,
      reallocatePorts: false,
      apply: true,
    });

    assert(result.success, JSON.stringify(result));
    assertEquals(result.data.applied, true);
    assertEquals(result.data.ports, [{ key: 'admin', from: null, to: 20001 }]);

    const registry = JSON.parse(
      await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')),
    ) as Registry;

    const saved = registry.workspaces[fx.workspace.id];
    assertEquals(saved.definitionHash, project.hash);
    assertEquals(saved.resources, fx.workspace.resources);
    assertEquals(saved.repositories, fx.workspace.repositories);
    assertEquals(saved.lastOperationId, trace.invocationId);

    assertEquals(
      registry.reservations.map(({ key, port }) => [key, port]),
      [
        ['admin', 20001],
        ['web', 20000],
      ],
    );

    assertEquals(
      await Deno.readTextFile(join(fx.workspaceRoot, 'src', 'main.ts')),
      'export const kept = true;\n',
    );

    assertEquals(unexpected, []);
    assertReadOnly(requests);

    const journal = await createState(fx.stateDirectory).replay(trace.invocationId);
    assert(journal.success);

    assertEquals(
      journal.data.map(({ step, outcome: journaled }) => [step, journaled]),
      [
        ['refresh_definition', 'intent'],
        ['refresh_definition', 'completed'],
      ],
    );
  },
);

Deno.test(
  'Workspaces.Refresh --reallocate-ports refuses while application containers run',
  async () => {
    const fx = await fixture('refresh-running');
    const { Refresh } = refreshHarness(fx, world(fx), (port) => Promise.resolve(port !== 20000));
    const registryPath = join(fx.stateDirectory, 'registry.json');
    const before = await Deno.readTextFile(registryPath);

    const result = await Refresh.execute({
      project: fx.project,
      workspace: fx.workspace,
      reallocatePorts: true,
      apply: true,
    });

    assertEquals(result, { success: false, errors: ['workspace_running'] });
    assertEquals(await Deno.readTextFile(registryPath), before);
  },
);

Deno.test(
  'ace workspace refresh <name> --reallocate-ports --yes moves a conflicting port of a stopped workspace',
  async () => {
    const fx = await fixture('refresh-reallocate');

    const state = world(fx, {
      containers: {
        cidweb000001: { service: 'web', status: 'exited' },
        cidstore0001: { service: 'store', status: 'exited' },
      },
    });

    const h = harness(fx, state);
    const parsed = parseArguments(['workspace', 'refresh', 'feature', '--yes']);
    assert(parsed.success);

    // The router wires --reallocate-ports later; the handler reads the raw flag.
    const input = { ...parsed.data, 'reallocate-ports': true } as Arguments;

    const result = await runRefresh({
      input,
      project: fx.project,
      workspace: fx.workspace,
      state: createState(fx.stateDirectory),
      trace: h.trace,
      runner: h.runner,
      signal: h.signal,
      available: (port) => Promise.resolve(port !== 20000),
    });

    assertEquals(result, {
      success: true,
      errors: [],
      data: {
        applied: true,
        definition: {
          recorded: fx.workspace.definitionHash,
          current: fx.project.hash,
          changed: false,
        },
        ports: [{ key: 'web', from: 20000, to: 20001 }],
        endpoints: [{ key: 'web', from: 'http://127.0.0.1:20000/', to: 'http://127.0.0.1:20001/' }],
        running: [],
        requiresUp: true,
        preserved: {
          volumes: [`${fx.composeProject}_records`],
          worktrees: [join(fx.workspaceRoot, 'src')],
        },
      },
    });

    const registry = JSON.parse(
      await Deno.readTextFile(join(fx.stateDirectory, 'registry.json')),
    ) as Registry;

    assertEquals(
      registry.reservations.map(({ key, port }) => [key, port]),
      [['web', 20001]],
    );

    assertEquals(registry.workspaces[fx.workspace.id].resources, fx.workspace.resources);
    assertEquals(h.unexpected, []);
    assertReadOnly(h.requests);
  },
);

Deno.test('ace workspace refresh refuses a name other than the selected workspace', async () => {
  const fx = await fixture('refresh-name');
  const h = harness(fx, world(fx));
  const parsed = parseArguments(['workspace', 'refresh', 'other']);
  assert(parsed.success);

  const result = await runRefresh({
    input: parsed.data,
    project: fx.project,
    workspace: fx.workspace,
    state: createState(fx.stateDirectory),
    trace: h.trace,
    runner: h.runner,
    signal: h.signal,
    available: alwaysFree,
  });

  assertEquals(result, { success: false, errors: ['workspace_not_found'] });
  assertEquals(h.requests, []);
});
