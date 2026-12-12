import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import {
  type ComposeModel,
  createDocker,
  createDockerInspection,
  type Docker,
  type Inspection,
} from '@/docker/docker.ts';
import { ManifestSchema } from '@/projects/projects.ts';
import { FetchWorkspaceEnvironment } from '@/projects/operations/fetchWorkspaceEnvironment.ts';
import {
  decodeShares,
  hostnameUnder,
  isPublicHostname,
  ngrokTokenFromConfig,
  publicOriginFromLogs,
  shareArguments,
  shareAuthImage,
  shareClientImage,
  shareLabels,
  type ShareSpec,
} from '@/stacks/lib/shareConfig.ts';
import { Down } from '@/stacks/operations/down.ts';
import type { Cloudflared } from '@/infrastructure/cloudflared.ts';
import { ShareStart, type ShareStartInput } from '@/stacks/operations/share/start.ts';
import { ShareStop } from '@/stacks/operations/share/stop.ts';
import { Status } from '@/stacks/operations/status.ts';
import { Stop } from '@/stacks/operations/stop.ts';
import { runWithTrace } from '@/core/trace.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';
import { composeProject, container, contextOf, fakeCompose, modelOf, tracing } from './fakes.ts';

const cloudflareBanner = [
  '2026-12-02T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
  '2026-12-02T10:00:02Z INF +--------------------------------------------------------+',
  '2026-12-02T10:00:02Z INF |  https://calm-river-demo.trycloudflare.com              |',
  '2026-12-02T10:00:02Z INF +--------------------------------------------------------+',
].join('\n');

const ngrokStarted =
  't=2026-12-02T10:00:02+0000 lvl=info msg="started tunnel" obj=tunnels name=command_line ' +
  'addr=http://web:80 url=https://f3a1-demo.ngrok-free.app';

const ngrokReserved =
  't=2026-12-02T10:00:02+0000 lvl=info msg="started tunnel" obj=tunnels name=command_line ' +
  'addr=http://web:80 url=https://demo.ngrok.app';

const manifest = {
  defaults: { services: ['web'], endpoint: 'web' },
  ports: {
    web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' },
    admin: { service: 'admin', target: 3000, variable: 'ACE_PORT_ADMIN' },
  },
  endpoints: {
    web: { service: 'web', port: 'web' },
    admin: { service: 'admin', port: 'admin', path: '/panel' },
  },
};

const ports = [
  { key: 'web', port: 8080 },
  { key: 'admin', port: 8081 },
];

const { endpoints: sharedEndpoints } = await FetchWorkspaceEnvironment.execute({
  manifest: contextOf(manifest).manifest,
  ports,
  workspaceName: 'feature',
  composeProject,
  variantName: null,
});

function sharedContext() {
  return contextOf(manifest, { ports, endpoints: structuredClone(sharedEndpoints) });
}

const sharedModel = modelOf({
  web: { ports: [{ target: 80, published: '8080', host_ip: '127.0.0.1' }] },
  admin: { ports: [{ target: 3000, published: '8081', host_ip: '127.0.0.1' }] },
});

const webSpec: ShareSpec = {
  composeProject,
  endpoint: 'web',
  service: 'web',
  provider: 'cloudflare',
  target: 'http://web:80',
  hostHeader: null,
  hostname: null,
  auth: null,
  localUrl: 'http://127.0.0.1:8080/',
  path: '/',
};

function shareContainer(spec: ShareSpec, status = 'running'): Inspection {
  return {
    Id: `id-share-${spec.endpoint}`,
    Name: `/${composeProject}-share-${spec.endpoint}`,
    Config: { Labels: shareLabels(spec) },
    State: { Status: status, ExitCode: status === 'running' ? 0 : 1 },
  } as Inspection;
}

// A Docker that keeps the containers it is told about: `run` adds the share it names, `rm` drops
// it, `logs` answers what `logs` says the container printed.
function fakeEngine({
  containers = [container('web'), container('admin')],
  logs = () => cloudflareBanner,
  runExitCode = 0,
  startedStatus = 'running',
  answers = true,
}: {
  containers?: Inspection[];
  logs?: (name: string) => string;
  runExitCode?: number;
  startedStatus?: string;
  // Whether the helper that requests the new URL gets an answer.
  answers?: boolean;
} = {}) {
  const calls: string[][] = [];

  const state = {
    containers: [...containers],
    tokenFiles: [] as string[],
    passwordFiles: [] as string[],
  };

  const nameOf = (inspected: Inspection) => (inspected.Name ?? '').replace(/^\//, '');

  const { signal } = new AbortController();

  const docker = createDocker({
    signal,
    runner: {
      run({ argv }) {
        if (argv[0] === 'ps') {
          return Promise.resolve(
            outcome({ stdout: state.containers.map(({ Id }) => Id).join('\n') }),
          );
        }

        if (argv[0] === 'container' && argv[1] === 'inspect') {
          const ref = argv.at(-1);
          const found = state.containers.find((entry) => entry.Id === ref || nameOf(entry) === ref);

          return Promise.resolve(
            outcome(
              found
                ? { stdout: JSON.stringify([found]) }
                : { exitCode: 1, stderr: 'No such container' },
            ),
          );
        }

        calls.push(argv);

        if (argv[0] === 'run' && !argv.includes('--name')) {
          const envFile = argv.indexOf('--env-file');

          if (envFile > 0) {
            state.passwordFiles.push(Deno.readTextFileSync(argv[envFile + 1]));
          }

          return Promise.resolve(
            outcome({
              stdout: envFile > 0 ? '$2a$14$hashOfThePassword\n' : '',
              stderr: '',
              exitCode: answers ? 0 : 1,
              truncated: false,
            }),
          );
        }

        if (argv[0] === 'run' && runExitCode === 0) {
          const name = argv[argv.indexOf('--name') + 1];
          const envFile = argv.indexOf('--env-file');

          if (envFile > 0) {
            state.tokenFiles.push(Deno.readTextFileSync(argv[envFile + 1]));
          }

          state.containers.push({
            Id: `id-${name}`,
            Name: `/${name}`,
            Config: { Labels: {} },
            State: { Status: startedStatus, ExitCode: startedStatus === 'running' ? 0 : 1 },
          } as Inspection);
        }

        if (argv[0] === 'rm') {
          state.containers = state.containers.filter((entry) => nameOf(entry) !== argv[2]);
        }

        return Promise.resolve(
          outcome({
            stdout: argv[0] === 'logs' ? logs(argv[1]) : '',
            stderr: argv[0] === 'run' && runExitCode ? 'pull access denied' : '',
            exitCode: argv[0] === 'run' ? runExitCode : 0,
            truncated: false,
          }),
        );
      },
    },
  });

  const inspection = createDockerInspection({ docker, signal });

  return { docker, inspection, calls, state };
}

// A Docker no validation may reach.
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error('Docker was touched before the validation ended');
    },
  },
) as unknown as Docker;

function startInput(overrides: Partial<ShareStartInput> = {}): ShareStartInput {
  const engine = fakeEngine();

  return {
    compose: fakeCompose({ model: sharedModel }).compose,
    docker: engine.docker,
    inspection: engine.inspection,
    context: sharedContext(),
    endpoints: [],
    confirmed: true,
    wait: { attempts: 3, pause: () => Promise.resolve() },
    ...overrides,
  };
}

// The start of a tunnel client, apart from the helper that checks its hostname.
function isClientRun(argv: string[]): boolean {
  return argv[0] === 'run' && argv.includes('--name') && !isGuardRun(argv);
}

// The start of the container that asks for a share's password.
function isGuardRun(argv: string[]): boolean {
  return argv[0] === 'run' && argv[argv.indexOf('--name') + 1].endsWith('-auth');
}

function rejectionOf(work: () => Promise<unknown>): Promise<Rejection> {
  return assertRejects(work, Rejection);
}

Deno.test('the tunnel client of each provider is started with its own arguments', () => {
  assertEquals(shareArguments(webSpec), ['tunnel', '--no-autoupdate', '--url', 'http://web:80']);

  assertEquals(
    shareArguments({ ...webSpec, target: 'https://web:443', hostHeader: 'shop.localhost' }),
    [
      'tunnel',
      '--no-autoupdate',
      '--url',
      'https://web:443',
      '--http-host-header',
      'shop.localhost',
      '--no-tls-verify',
    ],
  );

  assertEquals(shareArguments({ ...webSpec, provider: 'ngrok' }), [
    'http',
    'http://web:80',
    '--log=stdout',
    '--log-format=logfmt',
  ]);

  assertEquals(shareArguments({ ...webSpec, provider: 'ngrok', hostHeader: '127.0.0.1:8080' }), [
    'http',
    'http://web:80',
    '--log=stdout',
    '--log-format=logfmt',
    '--host-header=127.0.0.1:8080',
  ]);

  // With a hostname of the account, cloudflared runs the tunnel its token names and ngrok asks
  // for the reserved domain.
  assertEquals(shareArguments({ ...webSpec, hostname: 'demo.example.com' }), [
    'tunnel',
    '--no-autoupdate',
    'run',
    '--url',
    'http://web:80',
  ]);

  assertEquals(shareArguments({ ...webSpec, provider: 'ngrok', hostname: 'demo.ngrok.app' }), [
    'http',
    'http://web:80',
    '--log=stdout',
    '--log-format=logfmt',
    '--url=https://demo.ngrok.app',
  ]);
});

Deno.test('a hostname under the share domain is one label, and only real hostnames pass', () => {
  assertEquals(
    hostnameUnder('dev.example.com', 'shop_Feature', 'web'),
    'shop-feature-web.dev.example.com',
  );

  assertEquals(
    [
      'demo.example.com',
      'a-1.b.example.com',
      'example',
      'Demo.example.com',
      '-a.example.com',
      'a..com',
      'https://a.com',
    ].map(isPublicHostname),
    [true, true, false, false, false, false, false],
  );
});

Deno.test('the ngrok token is read from both formats of its configuration file', () => {
  assertEquals(ngrokTokenFromConfig('version: "2"\nauthtoken: 2abcDEF_123\n'), '2abcDEF_123');

  assertEquals(
    ngrokTokenFromConfig('version: "3"\nagent:\n    authtoken: "3xyz_789" # mine\n'),
    '3xyz_789',
  );

  assertEquals(ngrokTokenFromConfig('version: "3"\nagent:\n    region: us\n'), null);
});

Deno.test('the public origin is read from what each tunnel client prints', () => {
  const quick = { provider: 'cloudflare', hostname: null } as const;
  const named = { provider: 'cloudflare', hostname: 'demo.example.com' } as const;

  // A tunnel of an account prints no address: it is up once it says it is connected.
  assertEquals(publicOriginFromLogs(named, 'INF Starting tunnel tunnelID=7f1c'), null);

  assertEquals(
    publicOriginFromLogs(named, 'INF Registered tunnel connection connIndex=0 location=qro01'),
    'https://demo.example.com',
  );

  assertEquals(
    publicOriginFromLogs({ provider: 'ngrok', hostname: 'demo.ngrok.app' }, ngrokReserved),
    'https://demo.ngrok.app',
  );

  assertEquals(
    publicOriginFromLogs(quick, cloudflareBanner),
    'https://calm-river-demo.trycloudflare.com',
  );

  assertEquals(
    publicOriginFromLogs({ provider: 'ngrok', hostname: null }, ngrokStarted),
    'https://f3a1-demo.ngrok-free.app',
  );

  assertEquals(publicOriginFromLogs(quick, 'INF Requesting new quick Tunnel'), null);
  assertEquals(
    publicOriginFromLogs({ provider: 'ngrok', hostname: null }, 'lvl=info msg="open config file"'),
    null,
  );

  // Another provider's URL is not this provider's tunnel.
  assertEquals(publicOriginFromLogs(quick, ngrokStarted), null);
});

Deno.test('the shares of a stack are read from its containers and nothing else is one', () => {
  const adminSpec = { ...webSpec, endpoint: 'admin', service: 'admin', path: '/panel' };

  assertEquals(
    decodeShares([
      container('web'),
      shareContainer(webSpec),
      shareContainer({ ...adminSpec, hostHeader: 'shop.localhost' }, 'exited'),
    ]),
    [
      {
        ...adminSpec,
        hostHeader: 'shop.localhost',
        container: `${composeProject}-share-admin`,
        running: false,
        auth: null,
      },
      { ...webSpec, container: `${composeProject}-share-web`, running: true },
    ],
  );
});

Deno.test('Share.Start publishes the default endpoint through a Cloudflare tunnel', async () => {
  const engine = fakeEngine();

  const output = await ShareStart.execute(
    startInput({ docker: engine.docker, inspection: engine.inspection }),
  );

  assertEquals(output, {
    shares: [
      {
        endpoint: 'web',
        service: 'web',
        provider: 'cloudflare',
        url: 'https://calm-river-demo.trycloudflare.com/',
        localUrl: 'http://127.0.0.1:8080/',
        alreadyShared: false,
        answers: true,
        auth: null,
      },
    ],
  });

  const [run] = engine.calls.filter(isClientRun);

  assertEquals(run, [
    'run',
    '-d',
    '--name',
    `${composeProject}-share-web`,
    '--network',
    `${composeProject}_default`,
    '--label',
    `com.docker.compose.project=${composeProject}`,
    '--label',
    'com.docker.compose.oneoff=True',
    '--label',
    'dev.ace.share.endpoint=web',
    '--label',
    'dev.ace.share.provider=cloudflare',
    '--label',
    'dev.ace.share.service=web',
    '--label',
    'dev.ace.share.target=http://web:80',
    '--label',
    'dev.ace.share.host-header=',
    '--label',
    'dev.ace.share.local-url=http://127.0.0.1:8080/',
    '--label',
    'dev.ace.share.path=/',
    '--label',
    'dev.ace.share.hostname=',
    '--label',
    'dev.ace.share.auth=',
    'cloudflare/cloudflared:2026.11.2',
    'tunnel',
    '--no-autoupdate',
    '--url',
    'http://web:80',
  ]);
});

Deno.test(
  'Share.Start with all publishes every endpoint, each with its path and local host',
  async () => {
    const engine = fakeEngine();

    const { shares } = await ShareStart.execute(
      startInput({
        docker: engine.docker,
        inspection: engine.inspection,
        all: true,
        rewriteHost: true,
      }),
    );

    assertEquals(
      shares.map(({ endpoint, url }) => [endpoint, url]),
      [
        ['web', 'https://calm-river-demo.trycloudflare.com/'],
        ['admin', 'https://calm-river-demo.trycloudflare.com/panel'],
      ],
    );

    const runs = engine.calls.filter(isClientRun);

    assertEquals(runs.length, 2);
    assertEquals(runs[0].slice(-2), ['--http-host-header', '127.0.0.1:8080']);
    assertEquals(runs[1].slice(-4), [
      '--url',
      'http://admin:3000',
      '--http-host-header',
      '127.0.0.1:8081',
    ]);
  },
);

Deno.test(
  'Share.Start requests the new URL from a helper container, and says when it got no answer',
  async () => {
    const known = fakeEngine();

    await ShareStart.execute(startInput({ docker: known.docker, inspection: known.inspection }));

    assertEquals(known.calls.at(-1)?.slice(0, 5), [
      'run',
      '--rm',
      'alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f',
      'sh',
      '-c',
    ]);

    // The new name is asked of no resolver: the helper is told the domain whose address serves it.
    assertEquals(known.calls.at(-1)?.slice(-3), [
      'https://calm-river-demo.trycloudflare.com',
      'calm-river-demo.trycloudflare.com',
      'trycloudflare.com',
    ]);

    assertEquals(known.calls.at(-1)?.includes('--dns'), false);

    const unknown = fakeEngine({ answers: false });

    const { shares } = await ShareStart.execute(
      startInput({ docker: unknown.docker, inspection: unknown.inspection }),
    );

    assertEquals(shares[0].url, 'https://calm-river-demo.trycloudflare.com/');
    assertEquals(shares[0].answers, false);
    // The share stays: the address is good, only not seen to answer yet.
    assertEquals(unknown.state.containers.at(-1)?.Name, `/${composeProject}-share-web`);
    assertEquals(unknown.calls.filter(([verb]) => verb === 'rm').length, 0);
  },
);

Deno.test('Share.Start leaves a running share as it is and gives its URL again', async () => {
  const engine = fakeEngine({
    containers: [container('web'), shareContainer({ ...webSpec, provider: 'ngrok' })],
    logs: () => ngrokStarted,
  });

  const output = await ShareStart.execute(
    startInput({ docker: engine.docker, inspection: engine.inspection }),
  );

  assertEquals(output.shares, [
    {
      endpoint: 'web',
      service: 'web',
      provider: 'ngrok',
      url: 'https://f3a1-demo.ngrok-free.app/',
      localUrl: 'http://127.0.0.1:8080/',
      alreadyShared: true,
      answers: null,
      auth: null,
    },
  ]);

  assertEquals(
    engine.calls.map(([verb]) => verb),
    ['logs'],
  );
});

Deno.test('Share.Start replaces a share when another provider is asked for', async () => {
  const engine = fakeEngine({
    containers: [container('web'), shareContainer({ ...webSpec, provider: 'ngrok' })],
  });

  const output = await ShareStart.execute(
    startInput({ docker: engine.docker, inspection: engine.inspection, provider: 'cloudflare' }),
  );

  assertEquals(output.shares[0].provider, 'cloudflare');
  assertEquals(output.shares[0].alreadyShared, false);

  assertEquals(
    engine.calls.map(([verb]) => verb),
    ['rm', 'run', 'logs', 'run'],
  );

  assertEquals(engine.calls[0], ['rm', '--force', `${composeProject}-share-web`]);
});

Deno.test(
  'Share.Start hands the ngrok token to the client in a file it removes, never as an argument',
  async () => {
    const tokenDir = join(testRoot, 'share-token');

    await Deno.mkdir(tokenDir, { recursive: true });

    const engine = fakeEngine({ logs: () => ngrokStarted });

    const output = await ShareStart.execute(
      startInput({
        docker: engine.docker,
        inspection: engine.inspection,
        provider: 'ngrok',
        ngrokToken: 'token-123',
        tokenDir,
      }),
    );

    assertEquals(output.shares[0].url, 'https://f3a1-demo.ngrok-free.app/');
    assertEquals(engine.state.tokenFiles, ['NGROK_AUTHTOKEN=token-123\n']);
    assertEquals([...Deno.readDirSync(tokenDir)].length, 0);
    assertEquals(engine.calls.flat().filter((word) => word.includes('token-123')).length, 0);

    const [run] = engine.calls.filter(isClientRun);

    assertEquals(run.slice(-5), [
      'ngrok/ngrok:3.39.13-alpine',
      'http',
      'http://web:80',
      '--log=stdout',
      '--log-format=logfmt',
    ]);
  },
);

Deno.test('Share.Start refuses before Docker is asked to do anything', async () => {
  const stopped = fakeEngine({ containers: [container('web', { Status: 'exited', ExitCode: 0 })] });

  const internal = {
    ...sharedModel,
    services: {
      ...sharedModel.services,
      web: { ...sharedModel.services.web, networks: { back: {} } },
    },
    networks: { back: { name: `${composeProject}_back`, internal: true } },
  } as unknown as ComposeModel;

  const cases: [Partial<ShareStartInput>, unknown[]][] = [
    [{ endpoints: ['ghost'] }, [{ id: 'endpoint_unknown' }]],
    [
      { context: contextOf({ ...manifest, defaults: { services: ['web'] } }, { ports }) },
      [{ id: 'endpoint_unknown' }],
    ],
    [
      { provider: 'ngrok' },
      [{ id: 'share_token_missing', provider: 'ngrok', variable: 'NGROK_AUTHTOKEN' }],
    ],
    [
      { inspection: stopped.inspection, all: true },
      [
        { id: 'share_service_not_running', service: 'web' },
        { id: 'share_service_not_running', service: 'admin' },
      ],
    ],
    [
      { compose: fakeCompose({ model: internal }).compose },
      [{ id: 'share_network_internal', service: 'web' }],
    ],
  ];

  for (const [overrides, errors] of cases) {
    const rejection = await rejectionOf(() =>
      ShareStart.execute(startInput({ ...overrides, docker: untouchable })),
    );

    assertEquals(rejection.errors, errors);
  }
});

Deno.test('Share.Start removes a client that ended or gave no URL, and says which', async () => {
  const ended = fakeEngine({
    logs: () => 'ERR failed to request quick Tunnel',
    startedStatus: 'exited',
  });

  const failed = await rejectionOf(() =>
    ShareStart.execute(startInput({ docker: ended.docker, inspection: ended.inspection })),
  );

  assertEquals(failed.errors, [{ id: 'share_start_failed', endpoint: 'web' }]);
  assertEquals(failed.details?.stderr, 'ERR failed to request quick Tunnel\n');
  assertEquals(failed.details?.tool, 'cloudflare');
  assertEquals(ended.calls.at(-1), ['rm', '--force', `${composeProject}-share-web`]);
  assertEquals(decodeShares(ended.state.containers), []);

  const silent = fakeEngine({ logs: () => 'INF Requesting new quick Tunnel' });

  const late = await rejectionOf(() =>
    ShareStart.execute(startInput({ docker: silent.docker, inspection: silent.inspection })),
  );

  assertEquals(late.errors, [{ id: 'share_url_timeout', endpoint: 'web' }]);
  assertEquals(silent.calls.filter(([verb]) => verb === 'logs').length, 3);
  assertEquals(silent.calls.at(-1), ['rm', '--force', `${composeProject}-share-web`]);

  const refused = fakeEngine({ runExitCode: 125 });

  const unstarted = await rejectionOf(() =>
    ShareStart.execute(startInput({ docker: refused.docker, inspection: refused.inspection })),
  );

  assertEquals(unstarted.errors, [{ id: 'share_start_failed', endpoint: 'web' }]);
  assertEquals(unstarted.details?.stderr, 'pull access denied');
});

Deno.test('Share.Stop removes the named shares, or every share of the workspace', async () => {
  const adminSpec = { ...webSpec, endpoint: 'admin', service: 'admin' };
  const both = () => [container('web'), shareContainer(webSpec), shareContainer(adminSpec)];
  const context = sharedContext();
  const named = fakeEngine({ containers: both() });

  assertEquals(
    await ShareStop.execute({
      docker: named.docker,
      inspection: named.inspection,
      context,
      endpoints: ['admin'],
    }),
    { stopped: [{ endpoint: 'admin', provider: 'cloudflare' }] },
  );

  assertEquals(named.calls, [['rm', '--force', `${composeProject}-share-admin`]]);

  const every = fakeEngine({ containers: both() });

  assertEquals(
    await ShareStop.execute({
      docker: every.docker,
      inspection: every.inspection,
      context,
      endpoints: [],
    }),
    {
      stopped: [
        { endpoint: 'admin', provider: 'cloudflare' },
        { endpoint: 'web', provider: 'cloudflare' },
      ],
    },
  );

  const none = fakeEngine();

  assertEquals(
    await ShareStop.execute({
      docker: none.docker,
      inspection: none.inspection,
      context,
      endpoints: [],
    }),
    { stopped: [] },
  );

  assertEquals(none.calls, []);

  const unknown = await rejectionOf(() =>
    ShareStop.execute({
      docker: untouchable,
      inspection: none.inspection,
      context,
      endpoints: ['ghost'],
    }),
  );

  assertEquals(unknown.errors, [{ id: 'endpoint_unknown' }]);
});

Deno.test('Stacks.Status lists the shares with the URL of each tunnel', async () => {
  const engine = fakeEngine({
    containers: [
      container('web'),
      shareContainer(webSpec),
      shareContainer({ ...webSpec, endpoint: 'admin', service: 'admin', path: '/panel' }, 'exited'),
    ],
  });

  const status = await Status.execute({
    inspection: engine.inspection,
    docker: engine.docker,
    context: sharedContext(),
  });

  assertEquals(status.services, [
    { service: 'web', containerId: 'id-web', state: 'running', exitCode: 0 },
  ]);

  assertEquals(status.shares, [
    {
      endpoint: 'admin',
      service: 'admin',
      provider: 'cloudflare',
      url: null,
      localUrl: 'http://127.0.0.1:8080/',
      running: false,
      auth: null,
    },
    {
      endpoint: 'web',
      service: 'web',
      provider: 'cloudflare',
      url: 'https://calm-river-demo.trycloudflare.com/',
      localUrl: 'http://127.0.0.1:8080/',
      running: true,
      auth: null,
    },
  ]);

  const plain = fakeEngine({ containers: [container('web')] });

  const unshared = await Status.execute({
    inspection: plain.inspection,
    docker: plain.docker,
    context: sharedContext(),
  });

  assertEquals(Object.hasOwn(unshared, 'shares'), false);
});

Deno.test('Stacks.Stop ends the shares of the services it stops and keeps the others', async () => {
  const adminSpec = { ...webSpec, endpoint: 'admin', service: 'admin' };
  const both = () => [container('web'), shareContainer(webSpec), shareContainer(adminSpec)];
  const context = sharedContext();
  const one = fakeEngine({ containers: both() });

  await Stop.execute({
    compose: fakeCompose({ model: sharedModel }).compose,
    docker: one.docker,
    inspection: one.inspection,
    context,
    services: ['admin'],
  });

  assertEquals(one.calls, [['rm', '--force', `${composeProject}-share-admin`]]);

  const all = fakeEngine({ containers: both() });
  const { trace } = tracing();

  await runWithTrace(trace, () =>
    Stop.execute({
      compose: fakeCompose({ model: sharedModel }).compose,
      docker: all.docker,
      inspection: all.inspection,
      context,
      services: [],
    }),
  );

  assertEquals(trace.report.sharesRemoved, [
    { endpoint: 'admin', service: 'admin', provider: 'cloudflare' },
    { endpoint: 'web', service: 'web', provider: 'cloudflare' },
  ]);

  assertEquals(all.calls, [
    ['rm', '--force', `${composeProject}-share-admin`],
    ['rm', '--force', `${composeProject}-share-web`],
  ]);
});

Deno.test('Stacks.Down removes the shares before Compose removes the network', async () => {
  const order: string[] = [];
  const engine = fakeEngine({ containers: [container('web'), shareContainer(webSpec)] });
  const { command } = engine.docker;

  engine.docker.command = (argv: string[], deadline?: number) => {
    if (argv[0] === 'rm') {
      order.push(`docker ${argv.join(' ')}`);
    }

    return command(argv, deadline);
  };

  const { compose } = fakeCompose({
    model: sharedModel,
    answer: (argv) => {
      order.push(`compose ${argv.join(' ')}`);

      return undefined;
    },
  });

  const { trace } = tracing();

  await runWithTrace(trace, () =>
    Down.execute({
      compose,
      docker: engine.docker,
      inspection: engine.inspection,
      context: sharedContext(),
      own: () => Promise.resolve({ own: new Set<string>(), gone: new Set<string>() }),
    }),
  );

  assertEquals(trace.report.sharesRemoved, [
    { endpoint: 'web', service: 'web', provider: 'cloudflare' },
  ]);

  assertEquals(order, [
    `docker rm --force ${composeProject}-share-web`,
    'compose down --remove-orphans',
  ]);
});

// A cloudflared that keeps what it was asked and answers as the account would.
function fakeCloudflared({
  installed = true,
  loggedIn = true,
  existing = false,
  fails = '',
}: { installed?: boolean; loggedIn?: boolean; existing?: boolean; fails?: string } = {}) {
  const calls: string[][] = [];

  const answers: Record<string, string> = {
    list: existing ? '[{"id":"7f1c","name":"ace-tunnel"}]' : '[]',
    token: 'eyJhIjoiYWNjb3VudCJ9\n',
  };

  const cloudflared: Cloudflared = {
    command(argv) {
      calls.push(argv);

      if (!installed) {
        return Promise.resolve(null);
      }

      const failed = argv[1] === fails;

      return Promise.resolve({
        stdout: failed ? '' : (answers[argv[1]] ?? ''),
        stderr: failed ? 'An A, AAAA, or CNAME record with that host already exists.' : '',
        exitCode: failed ? 1 : 0,
        signal: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
      });
    },
    loggedIn: () => Promise.resolve(loggedIn),
  };

  return { cloudflared, calls };
}

const connected = 'INF Registered tunnel connection connIndex=0 location=qro01';

Deno.test(
  'Share.Start with a share domain runs a tunnel of the account under a hostname that stays',
  async () => {
    const engine = fakeEngine({ logs: () => connected });
    const account = fakeCloudflared();
    const tunnel = `ace-${composeProject}-web`;
    const hostname = `${composeProject}-web.dev.example.com`;

    const output = await ShareStart.execute(
      startInput({
        docker: engine.docker,
        inspection: engine.inspection,
        cloudflared: account.cloudflared,
        domain: 'dev.example.com',
      }),
    );

    assertEquals(output.shares, [
      {
        endpoint: 'web',
        service: 'web',
        provider: 'cloudflare',
        url: `https://${hostname}/`,
        localUrl: 'http://127.0.0.1:8080/',
        alreadyShared: false,
        answers: null,
        auth: null,
      },
    ]);

    assertEquals(account.calls, [
      ['--version'],
      ['tunnel', 'list', '--name', tunnel, '-o', 'json'],
      ['tunnel', 'create', tunnel],
      ['tunnel', 'route', 'dns', tunnel, hostname],
      ['tunnel', 'token', tunnel],
    ]);

    const [run] = engine.calls.filter(isClientRun);

    assertEquals(run.slice(-5), ['tunnel', '--no-autoupdate', 'run', '--url', 'http://web:80']);
    assertEquals(run.includes(`dev.ace.share.hostname=${hostname}`), true);
    // The token goes in the file Docker reads, and on no command line.
    assertEquals(engine.state.tokenFiles, ['TUNNEL_TOKEN=eyJhIjoiYWNjb3VudCJ9\n']);
    assertEquals(run.join(' ').includes('eyJhIjoiYWNjb3VudCJ9'), false);

    // The tunnel is there already the next time: it is not created again.
    const again = fakeCloudflared({ existing: true });
    const second = fakeEngine({ logs: () => connected });

    await ShareStart.execute(
      startInput({
        docker: second.docker,
        inspection: second.inspection,
        cloudflared: again.cloudflared,
        hostname: 'demo.example.com',
      }),
    );

    assertEquals(
      again.calls.map((argv) => argv.slice(0, 3).join(' ')),
      ['--version', 'tunnel list --name', `tunnel route dns`, `tunnel token ${tunnel}`],
    );

    assertEquals(again.calls[2], ['tunnel', 'route', 'dns', tunnel, 'demo.example.com']);
  },
);

Deno.test('Share.Start refuses a hostname it cannot give, before anything is started', async () => {
  const cases: [Partial<ShareStartInput>, unknown[]][] = [
    [{ hostname: 'demo.example.com', all: true }, [{ id: 'share_hostname_one_endpoint' }]],
    [
      { hostname: 'demo', cloudflared: fakeCloudflared().cloudflared },
      [{ id: 'share_hostname_invalid', hostname: 'demo' }],
    ],
    [{ hostname: 'demo.example.com' }, [{ id: 'share_cloudflared_missing' }]],
    [
      {
        hostname: 'demo.example.com',
        cloudflared: fakeCloudflared({ installed: false }).cloudflared,
      },
      [{ id: 'share_cloudflared_missing' }],
    ],
    [
      { domain: 'dev.example.com', cloudflared: fakeCloudflared({ loggedIn: false }).cloudflared },
      [{ id: 'share_cloudflare_login_missing' }],
    ],
  ];

  for (const [overrides, errors] of cases) {
    const rejection = await rejectionOf(() =>
      ShareStart.execute(startInput({ ...overrides, docker: untouchable })),
    );

    assertEquals(rejection.errors, errors);
  }

  // What cloudflared refuses ends the share before a client is started.
  const engine = fakeEngine();

  const refused = await rejectionOf(() =>
    ShareStart.execute(
      startInput({
        docker: engine.docker,
        inspection: engine.inspection,
        hostname: 'www.example.com',
        cloudflared: fakeCloudflared({ fails: 'route' }).cloudflared,
      }),
    ),
  );

  assertEquals(refused.errors, [{ id: 'share_tunnel_failed', endpoint: 'web' }]);
  assertEquals(engine.calls.filter(isClientRun).length, 0);
});

Deno.test(
  'Share.Start publishes nothing until it is confirmed, and asks for that last',
  async () => {
    const unconfirmed = await rejectionOf(() =>
      ShareStart.execute(startInput({ all: true, confirmed: false, docker: untouchable })),
    );

    assertEquals(unconfirmed.errors, [
      { id: 'share_confirmation_required', endpoints: 'web, admin' },
    ]);

    // Another refusal comes first: nobody is asked about a share that could not start.
    const tokenless = await rejectionOf(() =>
      ShareStart.execute(startInput({ provider: 'ngrok', confirmed: false, docker: untouchable })),
    );

    assertEquals(tokenless.errors[0].id, 'share_token_missing');

    // A share that runs already is published already: its URL is given without a confirmation.
    const engine = fakeEngine({ containers: [container('web'), shareContainer(webSpec)] });

    const { shares } = await ShareStart.execute(
      startInput({ docker: engine.docker, inspection: engine.inspection, confirmed: false }),
    );

    assertEquals(
      shares.map(({ endpoint, alreadyShared }) => [endpoint, alreadyShared]),
      [['web', true]],
    );
  },
);

Deno.test(
  'Share.Start with credentials puts a container that asks for them in front of the service',
  async () => {
    const engine = fakeEngine();
    const guard = `${composeProject}-share-web-auth`;

    const { shares } = await ShareStart.execute(
      startInput({
        docker: engine.docker,
        inspection: engine.inspection,
        auth: { user: 'ace', password: 'correct horse' },
      }),
    );

    assertEquals(shares[0].auth, { user: 'ace', password: 'correct horse' });

    // The password is hashed by Caddy from a file, and is on no command line.
    assertEquals(engine.state.passwordFiles, ['ACE_SHARE_PASSWORD=correct horse\n']);
    assertEquals(engine.calls.flat().join(' ').includes('correct horse'), false);

    const guardRun = engine.calls.find(isGuardRun) as string[];
    const [clientRun] = engine.calls.filter(isClientRun);

    assertEquals(guardRun.slice(0, 6), [
      'run',
      '-d',
      '--name',
      guard,
      '--network',
      `${composeProject}_default`,
    ]);

    assertEquals(guardRun.includes(`dev.ace.share.auth-for=web`), true);

    assertEquals(
      guardRun.at(-1),
      [
        '{',
        '\tadmin off',
        '\tauto_https off',
        '}',
        ':8080 {',
        '\tbasic_auth {',
        '\t\tace $2a$14$hashOfThePassword',
        '\t}',
        '\treverse_proxy http://web:80',
        '}',
        '',
      ].join('\n'),
    );

    // It is started before the tunnel, which reaches the service only through it.
    assertEquals(engine.calls.indexOf(guardRun) < engine.calls.indexOf(clientRun), true);
    assertEquals(clientRun.slice(-2), ['--url', `http://${guard}:8080`]);
    assertEquals(clientRun.includes('dev.ace.share.auth=ace'), true);

    // The container that asks is no share of its own.
    assertEquals(
      decodeShares(engine.state.containers).map(({ endpoint, auth }) => [endpoint, auth]),
      [],
    );
  },
);

Deno.test('a share with a password keeps it when run again, and goes with its guard', async () => {
  const guarded = { ...webSpec, auth: 'ace' };
  const guard = `${composeProject}-share-web-auth`;

  const containers = [
    container('web'),
    shareContainer(guarded),
    {
      Id: 'id-guard',
      Name: `/${guard}`,
      Config: { Labels: {} },
      State: { Status: 'running', ExitCode: 0 },
    },
  ] as Inspection[];

  const kept = fakeEngine({ containers });

  const { shares } = await ShareStart.execute(
    startInput({ docker: kept.docker, inspection: kept.inspection, confirmed: false }),
  );

  // The password was said when the share was made, and is kept nowhere.
  assertEquals(shares[0].alreadyShared, true);
  assertEquals(shares[0].auth, { user: 'ace', password: null });
  assertEquals(kept.calls.filter(([verb]) => verb === 'run' || verb === 'rm').length, 0);

  // Asking for credentials again makes new ones: the share and its guard are replaced.
  const renewed = fakeEngine({ containers });

  await ShareStart.execute(
    startInput({
      docker: renewed.docker,
      inspection: renewed.inspection,
      auth: { user: 'ace', password: 'another one' },
    }),
  );

  assertEquals(
    renewed.calls.filter(([verb]) => verb === 'rm').map((argv) => argv[2]),
    [`${composeProject}-share-web`, guard],
  );

  const stopping = fakeEngine({ containers });

  await ShareStop.execute({
    docker: stopping.docker,
    inspection: stopping.inspection,
    context: sharedContext(),
    endpoints: [],
  });

  assertEquals(
    stopping.calls.filter(([verb]) => verb === 'rm').map((argv) => argv[2]),
    [`${composeProject}-share-web`, guard],
  );

  const refused = await rejectionOf(() =>
    ShareStart.execute(
      startInput({ docker: untouchable, auth: { user: 'two words', password: 'x' } }),
    ),
  );

  assertEquals(refused.errors, [{ id: 'share_auth_invalid' }]);
});

Deno.test('Share.Start runs the images ace.yaml names in place of its own', async () => {
  const engine = fakeEngine();

  const images = {
    cloudflare: 'registry.example.com/cloudflared:2027.1.0',
    auth: 'registry.example.com/caddy:2.12.0',
  };

  const context = contextOf({ ...manifest, share: { images } }, { ports });

  const { endpoints } = await FetchWorkspaceEnvironment.execute({
    manifest: context.manifest,
    ports,
    workspaceName: 'feature',
    composeProject: context.composeProject,
    variantName: null,
  });

  await ShareStart.execute(
    startInput({
      docker: engine.docker,
      inspection: engine.inspection,
      context: { ...context, endpoints },
      auth: { user: 'ace', password: 'correct horse' },
    }),
  );

  const guardRun = engine.calls.find(isGuardRun) as string[];
  const [clientRun] = engine.calls.filter(isClientRun);
  const hashRun = engine.calls.find((argv) => argv.includes('--env-file')) as string[];

  assertEquals(clientRun.at(clientRun.indexOf('tunnel') - 1), images.cloudflare);
  assertEquals(guardRun.at(guardRun.indexOf('sh') - 1), images.auth);
  assertEquals(hashRun.slice(0, 3).concat(hashRun.slice(4, 6)), [
    'run',
    '--rm',
    '--env-file',
    images.auth,
    'sh',
  ]);

  // A provider the project names no image for keeps the one Ace ships with.
  assertEquals(shareClientImage(images, 'ngrok'), 'ngrok/ngrok:3.39.13-alpine');
  assertEquals(shareAuthImage({}), 'caddy:2.11.4-alpine');

  // An image is a reference, never something Docker would read as an option.
  for (const image of ['--privileged', 'caddy latest', '']) {
    assertEquals(
      ManifestSchema.shape.share.safeParse({ images: { cloudflare: image } }).success,
      false,
    );
  }

  assertEquals(
    ManifestSchema.shape.share.safeParse({ images: { other: 'caddy:2' } }).success,
    false,
  );
});

// A Docker that refuses to remove any container.
function refusingRemovals({ docker }: ReturnType<typeof fakeEngine>): Docker {
  const refused = { exitCode: 1, stdout: '', stderr: 'device busy', truncated: false };

  return {
    ...docker,
    command: (argv: string[], deadline?: number) =>
      argv[0] === 'rm'
        ? Promise.resolve({ ...refused, signal: null, timedOut: false, cancelled: false })
        : docker.command(argv, deadline),
  };
}

Deno.test('a share stop or down cannot remove is said, and the command goes on', async () => {
  const failure = { endpoint: 'web', provider: 'cloudflare', stderr: 'device busy' };
  const compose = () => fakeCompose({ model: sharedModel }).compose;

  for (const work of [Stop, Down]) {
    const engine = fakeEngine({ containers: [container('web'), shareContainer(webSpec)] });
    const { trace } = tracing();

    await runWithTrace(trace, () =>
      work.execute({
        compose: compose(),
        docker: refusingRemovals(engine),
        inspection: engine.inspection,
        context: sharedContext(),
        services: [],
        own: () => Promise.resolve({ own: new Set<string>(), gone: new Set<string>() }),
      }),
    );

    assertEquals(trace.report.shareFailures, [failure]);
    assertEquals(trace.report.sharesRemoved, undefined);
  }
});
