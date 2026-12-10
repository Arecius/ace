import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import {
  createDocker,
  createDockerInspection,
  type Inspection,
  ComposeModel,
} from '@/docker/docker.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import {
  decodeContainerRoutes,
  edgeAlias,
  encodeServiceRoutes,
  findRouteConflicts,
  proxyContainer,
  proxyDataVolume,
  type ProxyRoute,
  proxyRouteLabel,
  renderCaddyfile,
} from '@/stacks/lib/proxyConfig.ts';
import { EnsureProxyDir } from '@/stacks/operations/ensureProxyDir.ts';
import { proxyMountsOverride } from '@/stacks/lib/proxyMounts.ts';
import { resolveEndpoints } from '@/projects/lib/endpointUrls.ts';
import { ProxyDown } from '@/stacks/operations/proxyDown.ts';
import { ProxyStatus } from '@/stacks/operations/proxyStatus.ts';
import {
  disconnectProxyFromStack,
  ProxySync,
  trySyncProxy,
  withProxyLock,
} from '@/stacks/operations/proxySync.ts';
import { ProxyTrust } from '@/stacks/operations/proxyTrust.ts';
import { RemoveStackResources } from '@/stacks/operations/removeStackResources.ts';
import { SyncDeclaredProxy } from '@/stacks/operations/syncDeclaredProxy.ts';
import { SyncProxyAfterTeardown } from '@/stacks/operations/syncProxyAfterTeardown.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { runAce, symlink } from '../../../tests/helpers/derivedProject.ts';
import { testRoot } from '../../../tests/helpers/testRoot.ts';

const { signal } = new AbortController();

function ok(stdout = '', stderr = ''): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr,
    truncated: false,
  };
}

function failOutcome(stderr = 'boom', exitCode = 1): ProcessOutcome {
  return { ...ok('', stderr), exitCode };
}

function sampleRoute(overrides: Partial<ProxyRoute> = {}): ProxyRoute {
  return {
    composeProject: 'ace-shop-default-11111111',
    project: 'shop',
    workspace: 'default',
    endpoint: 'web',
    service: 'web',
    alias: edgeAlias('ace-shop-default-11111111', 'web'),
    network: 'ace-shop-default-11111111_default',
    target: 80,
    host: 'shop.localhost',
    wildcard: false,
    tls: true,
    path: '/',
    ...overrides,
  };
}

function routedContainer(id: string, routes: ProxyRoute[], status = 'running'): Inspection {
  return {
    Id: id,
    Name: `/${id}`,
    State: { Status: status, ExitCode: 0 },
    Config: {
      Labels: {
        'com.docker.compose.project': routes[0].composeProject,
        [proxyRouteLabel]: encodeServiceRoutes(routes),
      },
    },
  };
}

type FakeProxyState = {
  proxyStatus: string | null;
  // The stack networks the proxy is connected to, besides Docker's own `bridge`.
  proxyNetworks: string[];
  // The host folder the proxy has mounted as /etc/caddy.
  proxyMountSource: string | null;
  volumePresent: boolean;
  containers: Inspection[];
  certText: string;
  failOn?: (argv: string[]) => ProcessOutcome | null;
  requests: ProcessRequest[];
};

function createFakeProxyEnv(initial: Partial<FakeProxyState> = {}) {
  const state: FakeProxyState = {
    proxyStatus: null,
    proxyNetworks: [],
    proxyMountSource: null,
    volumePresent: false,
    containers: [],
    certText: '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n',
    requests: [],
    ...initial,
  };

  const runner: ProcessRunner = {
    run: (request) => {
      state.requests.push(request);

      if (request.executable === '/bin/sh') {
        const failed = state.failOn?.(request.argv);

        return Promise.resolve(failed ?? ok());
      }

      const { argv } = request;
      const failed = state.failOn?.(argv);

      if (failed) {
        return Promise.resolve(failed);
      }

      if (argv[0] === 'container' && argv[1] === 'inspect') {
        const id = argv.at(-1) ?? '';

        if (id === proxyContainer) {
          return Promise.resolve(
            state.proxyStatus
              ? ok(
                  JSON.stringify([
                    {
                      Id: 'proxy-cid',
                      State: { Status: state.proxyStatus, ExitCode: 0 },
                      NetworkSettings: {
                        Networks: Object.fromEntries(
                          ['bridge', ...state.proxyNetworks].map((name) => [name, {}]),
                        ),
                      },
                      Mounts: state.proxyMountSource
                        ? [
                            {
                              Type: 'bind',
                              Source: state.proxyMountSource,
                              Destination: '/etc/caddy',
                            },
                          ]
                        : [],
                    },
                  ]),
                )
              : failOutcome('No such container'),
          );
        }

        const found = state.containers.find((c) => c.Id === id);

        return Promise.resolve(
          found ? ok(JSON.stringify([found])) : failOutcome('No such container'),
        );
      }

      if (argv[0] === 'volume' && argv[1] === 'inspect' && argv.at(-1) === proxyDataVolume) {
        return Promise.resolve(
          state.volumePresent
            ? ok(JSON.stringify([{ Name: proxyDataVolume }]))
            : failOutcome('No such volume'),
        );
      }

      if (argv[0] === 'ps') {
        return Promise.resolve(ok(state.containers.map((c) => c.Id ?? '').join('\n')));
      }

      if (argv[0] === 'network' && argv[1] === 'connect' && argv.at(-1) === proxyContainer) {
        state.proxyNetworks = [...new Set([...state.proxyNetworks, argv[2]])];

        return Promise.resolve(ok());
      }

      if (argv[0] === 'network' && argv[1] === 'disconnect' && argv.at(-1) === proxyContainer) {
        state.proxyNetworks = state.proxyNetworks.filter((name) => name !== argv[2]);

        return Promise.resolve(ok());
      }

      if (argv[0] === 'volume' && argv[1] === 'rm' && argv[2] === proxyDataVolume) {
        state.volumePresent = false;

        return Promise.resolve(ok(`${proxyDataVolume}\n`));
      }

      if (argv[0] === 'rm' && argv.at(-1) === proxyContainer) {
        state.proxyStatus = null;
        state.proxyNetworks = [];
        state.proxyMountSource = null;

        return Promise.resolve(ok(`${proxyContainer}\n`));
      }

      if (argv[0] === 'run' && argv.includes('--name') && argv.includes(proxyContainer)) {
        state.proxyStatus = 'running';
        state.volumePresent = true;
        state.proxyNetworks = [];
        state.proxyMountSource =
          argv.find((arg) => arg.endsWith(':/etc/caddy:ro'))?.replace(':/etc/caddy:ro', '') ?? null;

        return Promise.resolve(ok('proxy-cid\n'));
      }

      if ((argv[0] === 'exec' || argv[0] === 'run') && argv.includes('cat')) {
        return Promise.resolve(ok(state.certText));
      }

      return Promise.resolve(ok());
    },
  };

  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  return { state, runner, docker, inspection };
}

Deno.test('manifest domain validation accepts valid configs and rejects invalid ones', () => {
  const base = {
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'], endpoint: 'web' },
    ports: {
      web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB', preferred: 38080 },
      api: { service: 'web', target: 4000, variable: 'ACE_PORT_API', preferred: 38081 },
    },
    endpoints: {
      web: { service: 'web', port: 'web', domain: { wildcard: true } },
      api: { service: 'web', port: 'api', domain: true },
    },
    variables: {
      APP_HOST: '{host.web}',
      API_URL: '{url.api}',
    },
  };

  const valid = ManifestSchema.safeParse(base);
  assert(valid.success);
  assertEquals(validateReferences(valid.data), []);

  const defaultEndpoints = resolveEndpoints(
    valid.data,
    [
      { key: 'web', port: 38080 },
      { key: 'api', port: 38081 },
    ],
    'default',
  );

  assertEquals(
    defaultEndpoints.map(({ key, host, url, wildcard, tls, proxy }) => ({
      key,
      host,
      url,
      wildcard,
      tls,
      proxy,
    })),
    [
      {
        key: 'web',
        host: 'shop.localhost',
        url: 'https://shop.localhost/',
        wildcard: true,
        tls: true,
        proxy: true,
      },
      {
        key: 'api',
        host: 'api.shop.localhost',
        url: 'https://api.shop.localhost/',
        wildcard: false,
        tls: true,
        proxy: true,
      },
    ],
  );

  const featureEndpoints = resolveEndpoints(
    valid.data,
    [
      { key: 'web', port: 38080 },
      { key: 'api', port: 38081 },
    ],
    'feature',
  );

  assertEquals(featureEndpoints[0].host, 'shop-feature.localhost');
  assertEquals(featureEndpoints[1].host, 'api.shop-feature.localhost');

  // tls with proxy: false is rejected
  const badTls = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', domain: { proxy: false, tls: true } },
    },
    variables: {},
  });

  assert(badTls.success);
  assertEquals(validateReferences(badTls.data), ['endpoint_invalid']);

  // conflicting scheme and tls is rejected
  const badScheme = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', scheme: 'http', domain: { tls: true } },
    },
    variables: {},
  });

  assert(badScheme.success);
  assertEquals(validateReferences(badScheme.data), ['endpoint_invalid']);

  // duplicate host across endpoints is rejected
  const duplicateHost = ManifestSchema.safeParse({
    ...base,
    endpoints: {
      web: { service: 'web', port: 'web', domain: '{base}' },
      api: { service: 'web', port: 'api', domain: '{base}' },
    },
    variables: {},
  });

  assert(duplicateHost.success);
  assertEquals(validateReferences(duplicateHost.data), ['endpoint_invalid']);
});

Deno.test('Caddyfile rendering and conflict detection handle wildcards and tls', () => {
  const routeA = sampleRoute({ host: 'shop.localhost', wildcard: true, tls: true });

  const routeB = sampleRoute({
    composeProject: 'ace-other-default-22222222',
    host: 'shop.localhost',
    tls: false,
  });

  assertEquals(findRouteConflicts([routeA, routeB]), [
    {
      host: 'shop.localhost',
      stacks: ['ace-other-default-22222222', 'ace-shop-default-11111111'],
    },
  ]);

  const caddyfile = renderCaddyfile([routeA]);
  assert(caddyfile.includes('https://shop.localhost, https://*.shop.localhost {'));
  assert(caddyfile.includes('\ttls internal'));
  assert(caddyfile.includes(`\treverse_proxy http://${routeA.alias}:80`));
});

Deno.test('renderCaddyfile separates blocks by one blank line and ends in one newline', () => {
  const first = sampleRoute({ host: 'a.localhost', tls: false, alias: 'ace-a' });

  const second = sampleRoute({
    composeProject: 'ace-shop-feat-22222222',
    host: 'b.localhost',
    alias: 'ace-b',
  });

  assertEquals(
    renderCaddyfile([second, first]),
    '# Generated by Ace from running stacks. Do not edit by hand.\n' +
      '\n' +
      'http://a.localhost {\n' +
      '\treverse_proxy http://ace-a:80\n' +
      '}\n' +
      '\n' +
      'https://b.localhost {\n' +
      '\ttls internal\n' +
      '\treverse_proxy http://ace-b:80\n' +
      '}\n',
  );

  assertEquals(
    renderCaddyfile([]),
    '# Generated by Ace from running stacks. Do not edit by hand.\n',
  );

  for (const routes of [[], [first], [second, first]]) {
    const rendered = renderCaddyfile(routes);

    assertEquals(rendered.endsWith('\n'), true);
    assertEquals(rendered.endsWith('\n\n'), false);
  }
});

Deno.test('edgeAlias is at most 63 characters and distinct for long and look-alike names', () => {
  const project = 'ace-shop-default-11111111';
  const long = 'a'.repeat(80);

  const aliases = [
    edgeAlias(project, 'web'),
    edgeAlias(project, 'web_api'),
    edgeAlias(project, 'web-api'),
    edgeAlias(project, `${long}1`),
    edgeAlias(project, `${long}2`),
    edgeAlias('ace-shop-feature-22222222', 'web'),
  ];

  assertEquals(new Set(aliases).size, aliases.length);
  assertEquals(
    aliases.map((alias) => alias.length <= 63),
    aliases.map(() => true),
  );

  assertEquals(edgeAlias(project, 'web'), edgeAlias(project, 'web'));

  for (const alias of aliases) {
    assert(/^ace-[a-z0-9-]+$/.test(alias) && !alias.endsWith('-'), alias);
  }

  assert(edgeAlias(project, 'web').startsWith('ace-shop-default-11111111-web-'));
});

Deno.test('decodeContainerRoutes ignores one-off task containers and counts replicas once', () => {
  const route = sampleRoute();
  const replicaOne = routedContainer('web-1', [route]);
  const replicaTwo = routedContainer('web-2', [route]);
  const task = routedContainer('web-run-1', [route]);

  task.Config = {
    Labels: { ...task.Config?.Labels, 'com.docker.compose.oneoff': 'True' },
  };

  const routes = decodeContainerRoutes([task, replicaOne, replicaTwo]);

  assertEquals(routes, [route]);
  assertEquals(decodeContainerRoutes([task]), []);
  assertEquals(renderCaddyfile(routes).match(/reverse_proxy/g)?.length, 1);
});

async function mountsContext(name: string, endpointsDomain = true) {
  const workspaceRoot = join(testRoot, name);
  await Deno.remove(workspaceRoot, { recursive: true }).catch(() => {});
  await Deno.mkdir(workspaceRoot, { recursive: true });

  const manifest = ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: { web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB', preferred: 38080 } },
    endpoints: { web: { service: 'web', port: 'web', domain: endpointsDomain } },
  });

  assert(manifest.success);

  const endpoints = resolveEndpoints(manifest.data, [{ key: 'web', port: 38080 }], 'default');

  return {
    project: {
      root: workspaceRoot,
      directory: workspaceRoot,
      manifest: manifest.data,
      manifestPath: join(workspaceRoot, 'ace.yaml'),
      hash: 'abc123',
    },
    manifest: manifest.data,
    projectRoot: workspaceRoot,
    workspaceName: 'default',
    workspaceRoot,
    composeProject: 'ace-shop-default-11111111',
    ports: [{ key: 'web', port: 38080 }],
    endpoints,
    variant: { name: null, set: {} },
    runningVariant: null,
    environment: {},
  };
}

function routeLabelOf(written: { services: Record<string, { labels: Record<string, string> }> }) {
  return decodeContainerRoutes([
    {
      State: { Status: 'running', ExitCode: 0 },
      Config: {
        Labels: {
          'com.docker.compose.project': 'ace-shop-default-11111111',
          ...written.services.web.labels,
        },
      },
    },
  ]);
}

Deno.test(
  'proxyMountsOverride puts the alias on the service own open network, never a shared one',
  async () => {
    const context = await mountsContext('proxy-mounts');

    // `backend` is internal, so the proxy reaches the service on `front`; `backend` stays.
    const model = {
      services: { web: { networks: { backend: {}, front: {} } } },
      volumes: {},
      networks: {
        backend: { name: 'ace-shop-default-11111111_backend', internal: true },
        front: { name: 'ace-shop-default-11111111_front' },
      },
    } as ComposeModel;

    const written = proxyMountsOverride({ context, model })!;
    const alias = edgeAlias(context.composeProject, 'web');

    assertEquals(Object.keys(written), ['services']);
    assertEquals(written.services.web.networks, { backend: {}, front: { aliases: [alias] } });

    assertEquals(routeLabelOf(written), [
      {
        composeProject: 'ace-shop-default-11111111',
        project: 'shop',
        workspace: 'default',
        endpoint: 'web',
        service: 'web',
        alias,
        network: 'ace-shop-default-11111111_front',
        target: 3000,
        host: 'web.shop.localhost',
        wildcard: false,
        tls: true,
        path: '/',
      },
    ]);

    // Without routes there is no override.
    assertEquals(proxyMountsOverride({ context: { ...context, endpoints: [] }, model }), null);
  },
);

Deno.test('proxyMountsOverride falls back to default when the model names no network', async () => {
  const context = await mountsContext('proxy-mounts-default');
  const model = { services: { web: {} }, volumes: {}, networks: {} } as ComposeModel;
  const written = proxyMountsOverride({ context, model })!;

  assertEquals(written.services.web.networks, {
    default: { aliases: [edgeAlias(context.composeProject, 'web')] },
  });

  assertEquals(routeLabelOf(written)[0].network, 'ace-shop-default-11111111_default');
});

function routeFor(composeProject: string, workspace: string, host: string): ProxyRoute {
  return sampleRoute({
    composeProject,
    workspace,
    host,
    alias: edgeAlias(composeProject, 'web'),
    network: `${composeProject}_default`,
  });
}

async function caddyfileOf(proxyDir: string): Promise<string | null> {
  return Deno.readTextFile(join(proxyDir, 'caddy', 'Caddyfile')).catch(() => null);
}

Deno.test(
  'ProxySync starts, joins stack networks, reloads, stays unchanged and stops the idle proxy',
  async () => {
    const proxyDir = join(testRoot, 'proxy-sync-unit');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const first = sampleRoute();
    const env = createFakeProxyEnv({ containers: [routedContainer('c1', [first])] });
    const input = { docker: env.docker, inspection: env.inspection, proxyDir };

    const started = await ProxySync.execute(input);

    assertEquals(started.status, 'running');
    assertEquals(started.action, 'started');
    assertEquals(env.state.proxyStatus, 'running');
    assertEquals(env.state.proxyNetworks, ['ace-shop-default-11111111_default']);

    const run = env.state.requests.find((request) => request.argv[0] === 'run')!;

    assertEquals(run.argv.includes('--network'), false);

    assertEquals((await ProxySync.execute(input)).action, 'unchanged');

    const second = routeFor('ace-shop-feat-22222222', 'feat', 'shop-feat.localhost');
    env.state.containers.push(routedContainer('c2', [second]));

    const reloaded = await ProxySync.execute(input);

    assertEquals(reloaded.action, 'reloaded');
    assertEquals(reloaded.routes.length, 2);
    assertEquals(env.state.proxyNetworks, [first.network, second.network].sort());

    // The second stack stops routing: the proxy leaves its network and keeps the first.
    env.state.containers = [routedContainer('c1', [first])];

    assertEquals((await ProxySync.execute(input)).action, 'reloaded');
    assertEquals(env.state.proxyNetworks, [first.network]);

    // Removing all containers stops the idle proxy.
    env.state.containers = [];

    assertEquals(await ProxySync.execute(input), {
      status: 'stopped',
      action: 'stopped',
      routes: [],
    });

    assertEquals(env.state.proxyStatus, null);
  },
);

Deno.test(
  'a host conflict leaves out only the conflicting hosts and refuses the stacks in it',
  async () => {
    const proxyDir = join(testRoot, 'proxy-sync-conflict');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const shop = sampleRoute();
    const feature = routeFor('ace-shop-feat-22222222', 'feat', 'shop-feat.localhost');
    const other = routeFor('ace-other-default-33333333', 'default', 'shop.localhost');

    const env = createFakeProxyEnv({
      containers: [
        routedContainer('c1', [shop]),
        routedContainer('c2', [feature]),
        routedContainer('c3', [other]),
      ],
    });

    const input = { docker: env.docker, inspection: env.inspection, proxyDir };

    // A sync for no stack in particular refuses, after it served what it could.
    const refused = await assertRejects(() => ProxySync.execute(input), Rejection);

    assertEquals(refused.errors, [
      {
        id: 'proxy_host_conflict',
        host: 'shop.localhost',
        stacks: `${other.composeProject},${shop.composeProject}`,
      },
    ]);

    const served = await caddyfileOf(proxyDir);

    assert(served?.includes('https://shop-feat.localhost {'));
    assertEquals(served?.includes('https://shop.localhost'), false);
    assertEquals(env.state.proxyStatus, 'running');
    assertEquals(env.state.proxyNetworks, [feature.network]);

    // A stack outside the conflict is not refused for it, and nothing changes.
    const unaffected = await ProxySync.execute({
      ...input,
      composeProject: feature.composeProject,
    });

    assertEquals(unaffected.action, 'unchanged');
    assertEquals(unaffected.routes, [feature]);

    // The stack in the conflict is refused.
    const involved = await assertRejects(
      () => ProxySync.execute({ ...input, composeProject: other.composeProject }),
      Rejection,
    );

    assertEquals(
      involved.errors.map(({ id }) => id),
      ['proxy_host_conflict'],
    );

    // Teardown syncs never fail on it.
    await trySyncProxy(input);

    // When only conflicting routes remain, the idle proxy stops, and the conflict is still refused.
    env.state.containers = [routedContainer('c1', [shop]), routedContainer('c3', [other])];

    await assertRejects(() => ProxySync.execute(input), Rejection);
    assertEquals(env.state.proxyStatus, null);
    assertEquals(await caddyfileOf(proxyDir), null);
  },
);

Deno.test(
  'ProxySync refuses with proxy_network_failed when a stack network cannot be joined',
  async () => {
    const proxyDir = join(testRoot, 'proxy-sync-network');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const env = createFakeProxyEnv({
      containers: [routedContainer('c1', [sampleRoute()])],
      failOn: (argv) =>
        argv[0] === 'network' && argv[1] === 'connect'
          ? failOutcome('endpoint failed to attach')
          : null,
    });

    const refused = await assertRejects(
      () => ProxySync.execute({ docker: env.docker, inspection: env.inspection, proxyDir }),
      Rejection,
    );

    assertEquals(
      refused.errors.map(({ id }) => id),
      ['proxy_network_failed'],
    );
  },
);

Deno.test('ProxySync skips a stack network that is gone and still serves the others', async () => {
  for (const message of [
    'Error response from daemon: network ace-gone_default not found',
    'Error response from daemon: No such network: ace-gone_default',
  ]) {
    const proxyDir = join(testRoot, 'proxy-sync-network-gone');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const healthy = sampleRoute();
    const gone = routeFor('ace-gone-default-33333333', 'default', 'gone.localhost');

    const env = createFakeProxyEnv({
      containers: [routedContainer('c1', [healthy]), routedContainer('c2', [gone])],
      failOn: (argv) =>
        argv[0] === 'network' && argv[1] === 'connect' && argv[2] === gone.network
          ? failOutcome(message)
          : null,
    });

    const synced = await ProxySync.execute({
      docker: env.docker,
      inspection: env.inspection,
      proxyDir,
    });

    assertEquals(synced.action, 'started');
    assertEquals(env.state.proxyNetworks, [healthy.network]);
    assertEquals(
      synced.routes.map(({ host }) => host),
      ['gone.localhost', 'shop.localhost'],
    );
  }
});

Deno.test('disconnectProxyFromStack leaves only the networks of that stack', async () => {
  const env = createFakeProxyEnv({
    proxyStatus: 'running',
    proxyNetworks: [
      'ace-shop-default-11111111_default',
      'ace-shop-default-11111111_front',
      'ace-shop-feat-22222222_default',
    ],
  });

  await disconnectProxyFromStack(env.docker, 'ace-shop-default-11111111');

  assertEquals(env.state.proxyNetworks, ['ace-shop-feat-22222222_default']);

  const absent = createFakeProxyEnv();

  await disconnectProxyFromStack(absent.docker, 'ace-shop-default-11111111');

  assertEquals(
    absent.state.requests.filter((request) => request.argv[1] === 'disconnect'),
    [],
  );
});

Deno.test(
  'a running proxy keeps its own configuration folder until that folder is gone',
  async () => {
    const runtime = join(testRoot, 'proxy-sync-mount-runtime');
    const liveParent = join(testRoot, 'proxy-sync-mount-live');
    const live = join(liveParent, 'caddy');
    await Deno.remove(runtime, { recursive: true }).catch(() => {});
    await Deno.remove(liveParent, { recursive: true }).catch(() => {});
    await Deno.mkdir(live, { recursive: true });

    const previous = Deno.env.get('ACE_PROXY_DIR');
    Deno.env.set('ACE_PROXY_DIR', runtime);

    try {
      const env = createFakeProxyEnv({
        proxyStatus: 'running',
        proxyMountSource: live,
        containers: [routedContainer('c1', [sampleRoute()])],
      });

      const input = { docker: env.docker, inspection: env.inspection };

      assertEquals((await ProxySync.execute(input)).action, 'reloaded');
      assert((await Deno.readTextFile(join(live, 'Caddyfile'))).includes('shop.localhost'));
      assertEquals(await caddyfileOf(runtime), null);
      assertEquals(
        env.state.requests.filter((request) => request.argv[0] === 'rm'),
        [],
      );

      // The lock sits next to the folder the proxy mounted, which is where the sync wrote.
      assertEquals(await exists(join(liveParent, 'proxy.lock')), true);
      assertEquals(await exists(join(runtime, 'proxy.lock')), false);

      // The folder the proxy mounted is gone: it is started again on the current one.
      await Deno.remove(liveParent, { recursive: true });

      assertEquals((await ProxySync.execute(input)).action, 'started');
      assertEquals(env.state.proxyMountSource, join(runtime, 'caddy'));
      assert((await caddyfileOf(runtime))?.includes('shop.localhost'));
      assertEquals(env.state.proxyNetworks, ['ace-shop-default-11111111_default']);
      assertEquals(await exists(join(runtime, 'proxy.lock')), true);
    } finally {
      if (previous === undefined) {
        Deno.env.delete('ACE_PROXY_DIR');
      } else {
        Deno.env.set('ACE_PROXY_DIR', previous);
      }
    }
  },
);

async function exists(path: string): Promise<boolean> {
  return (await Deno.stat(path).catch(() => null)) !== null;
}

function proxyInspects(env: ReturnType<typeof createFakeProxyEnv>): number {
  return env.state.requests.filter(
    ({ argv }) => argv[1] === 'inspect' && argv.at(-1) === proxyContainer,
  ).length;
}

Deno.test(
  'a sync asked for another folder than the running proxy mounts starts the proxy again there',
  async () => {
    const asked = join(testRoot, 'proxy-sync-explicit-asked');
    const liveParent = join(testRoot, 'proxy-sync-explicit-live');
    await Deno.remove(asked, { recursive: true }).catch(() => {});
    await Deno.remove(liveParent, { recursive: true }).catch(() => {});
    await Deno.mkdir(join(liveParent, 'caddy'), { recursive: true });

    const env = createFakeProxyEnv({
      proxyStatus: 'running',
      proxyMountSource: join(liveParent, 'caddy'),
      containers: [routedContainer('c1', [sampleRoute()])],
    });

    const synced = await ProxySync.execute({
      docker: env.docker,
      inspection: env.inspection,
      proxyDir: asked,
    });

    // What was validated and written is what the proxy now mounts.
    assertEquals(synced.action, 'started');
    assertEquals(env.state.proxyMountSource, join(asked, 'caddy'));
    assert((await caddyfileOf(asked))?.includes('shop.localhost'));
    assertEquals(await caddyfileOf(liveParent), null);
    assertEquals(await exists(join(asked, 'proxy.lock')), true);

    const validated = env.state.requests.find(({ argv }) => argv.includes('validate'))!;

    assertEquals(validated.argv.includes(`${join(asked, 'caddy')}:/etc/caddy:ro`), true);
  },
);

Deno.test('a mount folder Ace cannot trust refuses the sync cleanly', async () => {
  const base = join(testRoot, 'proxy-sync-untrusted-mount');
  await Deno.remove(base, { recursive: true }).catch(() => {});
  await Deno.mkdir(join(base, 'real', 'caddy'), { recursive: true });
  await symlink(join(base, 'real'), join(base, 'link'));

  const env = createFakeProxyEnv({
    proxyStatus: 'running',
    proxyMountSource: join(base, 'link', 'caddy'),
    containers: [routedContainer('c1', [sampleRoute()])],
  });

  const refused = await assertRejects(
    () => ProxySync.execute({ docker: env.docker, inspection: env.inspection }),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'proxy_dir_untrusted' }]);
  assertEquals(
    env.state.requests.filter(({ argv }) => argv[1] === 'connect' || argv[0] === 'exec'),
    [],
  );
});

Deno.test(
  'ProxySync waits for the lock and works on the folder the proxy has by then',
  async () => {
    const first = join(testRoot, 'proxy-sync-lock-first');
    const second = join(testRoot, 'proxy-sync-lock-second');
    await Deno.remove(first, { recursive: true }).catch(() => {});
    await Deno.remove(second, { recursive: true }).catch(() => {});
    await Deno.mkdir(join(first, 'caddy'), { recursive: true });
    await Deno.mkdir(join(second, 'caddy'), { recursive: true });

    const env = createFakeProxyEnv({
      proxyStatus: 'running',
      proxyMountSource: join(first, 'caddy'),
      containers: [routedContainer('c1', [sampleRoute()])],
    });

    let release: () => void = () => {};

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    let locked: () => void = () => {};

    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const holder = withProxyLock(env.docker, () => {
      locked();

      return held;
    });

    await isLocked;

    const inspectsBefore = proxyInspects(env);
    const waiting = ProxySync.execute({ docker: env.docker, inspection: env.inspection });

    // The sync has read where the lock is, and nothing else happens while the lock is held.
    for (let tick = 0; proxyInspects(env) === inspectsBefore && tick < 500; tick += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 5);
      });
    }

    assertEquals(proxyInspects(env), inspectsBefore + 1);
    assertEquals(
      env.state.requests.filter(({ argv }) => argv[0] === 'exec' || argv[1] === 'connect'),
      [],
    );

    // The proxy is started again elsewhere while the sync waits.
    env.state.proxyMountSource = join(second, 'caddy');
    release();
    await holder;

    assertEquals((await waiting).action, 'reloaded');
    assert((await caddyfileOf(second))?.includes('shop.localhost'));
    assertEquals(await caddyfileOf(first), null);
    assertEquals(await exists(join(second, 'proxy.lock')), true);
  },
);

Deno.test('withProxyLock runs one holder at a time and releases after a failure', async () => {
  const proxyDir = join(testRoot, 'proxy-lock-serial');
  await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

  const env = createFakeProxyEnv();
  const order: string[] = [];

  const hold = (name: string, failing = false) =>
    withProxyLock(
      env.docker,
      async () => {
        order.push(`${name}:in`);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });

        order.push(`${name}:out`);

        if (failing) {
          throw new Error('work failed');
        }

        return name;
      },
      proxyDir,
    );

  const [a, b] = await Promise.allSettled([hold('a', true), hold('b')]);

  assertEquals(a.status, 'rejected');
  assertEquals(b.status === 'fulfilled' ? b.value : null, 'b');
  assertEquals(order.length, 4);
  assertEquals(order[0].replace(':in', ''), order[1].replace(':out', ''));
  assertEquals(order[2].replace(':in', ''), order[3].replace(':out', ''));
  assertEquals(order[1].endsWith(':out') && order[2].endsWith(':in'), true);
});

Deno.test(
  'Stacks.EnsureProxyDir makes a private folder and rejects with proxy_dir_untrusted one it cannot trust',
  async () => {
    const base = join(testRoot, 'proxy-secure-dir');
    await Deno.remove(base, { recursive: true }).catch(() => {});
    await Deno.mkdir(base, { recursive: true });

    const dir = join(base, 'nested', 'proxy');

    assertEquals(await EnsureProxyDir.execute({ dir }), dir);
    assertEquals((await Deno.lstat(dir)).mode! % 0o1000, 0o700);

    // A loose folder of the user's own is closed to the others.
    await Deno.chmod(dir, 0o755);
    await EnsureProxyDir.execute({ dir });

    assertEquals((await Deno.lstat(dir)).mode! % 0o1000, 0o700);

    const target = join(base, 'elsewhere');
    const link = join(base, 'link');
    await Deno.mkdir(target);
    await symlink(target, link);

    const viaLink = await assertRejects(() => EnsureProxyDir.execute({ dir: link }), Rejection);

    assertEquals(viaLink.errors, [{ id: 'proxy_dir_untrusted' }]);

    const file = join(base, 'file');
    await Deno.writeTextFile(file, '');

    const notFolder = await assertRejects(() => EnsureProxyDir.execute({ dir: file }), Rejection);

    assertEquals(notFolder.errors, [{ id: 'proxy_dir_untrusted' }]);

    // Owned by someone else than the user who probes it.
    const mine = (await Deno.lstat(dir)).uid;

    const foreign = await assertRejects(
      () => EnsureProxyDir.execute({ dir, uid: () => (mine ?? 0) + 1 }),
      Rejection,
    );

    assertEquals(foreign.errors, [{ id: 'proxy_dir_untrusted' }]);
  },
);

Deno.test('ProxyStatus, ProxyDown, and ProxyTrust report state and export CA safely', async () => {
  const proxyDir = join(testRoot, 'proxy-ops-unit');
  await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

  const route = sampleRoute();

  const env = createFakeProxyEnv({
    proxyStatus: 'running',
    proxyNetworks: [route.network],
    volumePresent: true,
    containers: [routedContainer('c1', [route])],
  });

  const status = await ProxyStatus.execute({ docker: env.docker, inspection: env.inspection });
  assertEquals(status.running, true);
  assertEquals(status.networks, [route.network]);
  assertEquals(status.routes.length, 1);

  const printed = await ProxyTrust.execute({
    docker: env.docker,
    runner: env.runner,
    signal,
    proxyDir,
    print: true,
    os: 'darwin',
  });

  assertEquals(printed.installed, false);
  assert(printed.command?.includes('/usr/bin/security add-trusted-cert'));
  assert((await Deno.readTextFile(printed.certPath)).includes('BEGIN CERTIFICATE'));
  assertEquals((await Deno.lstat(printed.certPath)).mode! % 0o1000, 0o600);
  assertEquals((await Deno.lstat(proxyDir)).mode! % 0o1000, 0o700);

  const installed = await ProxyTrust.execute({
    docker: env.docker,
    runner: env.runner,
    signal,
    proxyDir,
    print: false,
    os: 'darwin',
  });

  assertEquals(installed.installed, true);

  // Refuses if exported data contains a private key.
  env.state.certText = '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n';

  const invalidCa = await assertRejects(
    () =>
      ProxyTrust.execute({
        docker: env.docker,
        runner: env.runner,
        signal,
        proxyDir,
        print: true,
      }),
    Rejection,
  );

  assertEquals(invalidCa.errors, [{ id: 'proxy_ca_invalid' }]);

  const down = await ProxyDown.execute({ docker: env.docker, volumes: true, proxyDir });
  assertEquals(down, { stopped: true, removedVolume: true });
});

// Runs `work` and gives what it said and what it noted in the report.
async function saying(work: () => Promise<unknown>) {
  const said: unknown[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ event, context }) => {
      if (event === 'notice') {
        said.push(context);
      }
    },
  };

  await runWithTrace(trace, work);

  return { said, report: trace.report };
}

const change = (action: string, network: string | null = null) => ({
  action,
  network,
  workspace: 'feature',
});

Deno.test(
  'ProxySync says each change it makes to the shared proxy, and no change is silent',
  async () => {
    const proxyDir = join(testRoot, 'proxy-sync-says');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    const first = sampleRoute();
    const second = routeFor('ace-shop-feature-22222222', 'feature', 'feature.shop.localhost');
    const env = createFakeProxyEnv({ containers: [routedContainer('c1', [first])] });

    const input = {
      docker: env.docker,
      inspection: env.inspection,
      proxyDir,
      workspace: 'feature',
    };

    const sync = () => saying(() => ProxySync.execute(input));

    const started = await sync();

    assertEquals(started.said, [
      { id: 'proxy_started', workspace: 'feature' },
      { id: 'proxy_network_connected', network: first.network },
    ]);

    assertEquals(started.report, {
      proxyChanges: [change('started'), change('connected', first.network)],
    });

    assertEquals(await sync(), { said: [], report: {} });

    env.state.containers = [routedContainer('c1', [first]), routedContainer('c2', [second])];

    assertEquals((await sync()).report, {
      proxyChanges: [change('connected', second.network), change('reloaded')],
    });

    const left = await saying(() =>
      disconnectProxyFromStack(env.docker, second.composeProject, 'feature'),
    );

    assertEquals(left.said, [{ id: 'proxy_network_disconnected', network: second.network }]);

    env.state.containers = [];

    const removed = await sync();

    assertEquals(removed.said.at(-1), { id: 'proxy_removed', workspace: 'feature' });
    assertEquals(removed.report.proxyChanges instanceof Array, true);
    assertEquals(await sync(), { said: [], report: {} });
  },
);

Deno.test(
  'a person reads the proxy lines, and --json --quiet still carries the changes',
  async () => {
    const runtime = join(testRoot, 'proxy-lines');
    const previous = Deno.env.get('ACE_PROXY_DIR');
    Deno.env.set('ACE_PROXY_DIR', runtime);

    try {
      const run = async (args: string[]) => {
        await Deno.remove(runtime, { recursive: true }).catch(() => {});

        const env = createFakeProxyEnv({ containers: [routedContainer('c1', [sampleRoute()])] });

        return runAce({ args, cwd: testRoot, runner: env.runner });
      };

      const human = await run(['proxy', 'up']);

      assert(human.stderr.includes('Started the shared proxy\n'), human.stderr);
      assert(
        human.stderr.includes(`Connected the shared proxy to network ${sampleRoute().network}`),
        human.stderr,
      );

      const quiet = await run(['proxy', 'up', '--json', '--quiet']);

      assertEquals(quiet.stderr, '');
      assertEquals(
        (JSON.parse(quiet.stdout) as { report: { proxyChanges: unknown[] } }).report.proxyChanges,
        [
          { action: 'started', network: null, workspace: null },
          { action: 'connected', network: sampleRoute().network, workspace: null },
        ],
      );

      const events = await run(['proxy', 'up', '--json']);

      assert(events.stderr.includes('"event":"change"'), events.stderr);
    } finally {
      if (previous === undefined) {
        Deno.env.delete('ACE_PROXY_DIR');
      } else {
        Deno.env.set('ACE_PROXY_DIR', previous);
      }
    }
  },
);

Deno.test(
  'a proxy step that fails is said and kept in the report, and does not reject',
  async () => {
    const env = createFakeProxyEnv({ containers: [routedContainer('c1', [sampleRoute()])] });
    const proxyDir = join(testRoot, 'proxy-failure');
    await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

    // Only the run that starts the container, not the one that checks the configuration.
    env.state.failOn = (argv) =>
      argv[0] === 'run' && argv.includes('-d') ? failOutcome('no space left') : null;

    const { said, report } = await saying(() =>
      SyncProxyAfterTeardown.execute({
        docker: env.docker,
        inspection: env.inspection,
        proxyDir,
        workspace: 'feature',
      }),
    );

    const failure = { error: 'proxy_start_failed', stderr: 'no space left', workspace: 'feature' };

    assertEquals(said, [{ id: 'proxy_step_failed', ...failure }]);
    assertEquals(report.proxyFailures, [failure]);
  },
);

Deno.test('replacing the proxy container says it was replaced', async () => {
  const env = createFakeProxyEnv({ containers: [routedContainer('c1', [sampleRoute()])] });
  const proxyDir = join(testRoot, 'proxy-replaced');
  await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

  env.state.proxyStatus = 'exited';

  const { said } = await saying(() =>
    ProxySync.execute({ docker: env.docker, inspection: env.inspection, proxyDir }),
  );

  assertEquals(said[0], { id: 'proxy_replaced', workspace: null });
});

Deno.test('a replacement that does not start says no proxy is running', async () => {
  const env = createFakeProxyEnv({ containers: [routedContainer('c1', [sampleRoute()])] });
  const proxyDir = join(testRoot, 'proxy-gone');
  await Deno.remove(proxyDir, { recursive: true }).catch(() => {});

  env.state.proxyStatus = 'exited';
  env.state.failOn = (argv) =>
    argv[0] === 'run' && argv.includes('-d') ? failOutcome('no space left') : null;

  const { said, report } = await saying(() =>
    trySyncProxy({ docker: env.docker, inspection: env.inspection, proxyDir }),
  );

  assertEquals(said[0], { id: 'proxy_replacement_failed', workspace: null });
  assertEquals(report.proxyChanges, [{ action: 'removed', network: null, workspace: null }]);
});

Deno.test(
  'Stacks.SyncDeclaredProxy only reconciles the proxy for a stack with routes',
  async () => {
    const route = sampleRoute();
    const env = createFakeProxyEnv({ containers: [routedContainer('c1', [route])] });
    const { docker, inspection } = env;
    const unrouted = await mountsContext('proxy-sync-unrouted', false);

    await SyncDeclaredProxy.execute({ docker, inspection, context: unrouted });

    assertEquals(env.state.requests, []);

    const context = await mountsContext('proxy-sync-routed');

    await SyncDeclaredProxy.execute({ docker, inspection, context });

    assertEquals(env.state.proxyNetworks, [route.network]);
    assertEquals(
      env.state.requests.filter(({ argv }) => argv[1] === 'connect').map(({ argv }) => argv),
      [['network', 'connect', route.network, 'ace-proxy']],
    );
  },
);

Deno.test(
  'Stacks.RemoveStackResources disconnects the proxy before removing its network',
  async () => {
    const route = sampleRoute();
    const container = routedContainer('web', [route]);
    const env = createFakeProxyEnv({ proxyStatus: 'running', proxyNetworks: [route.network] });

    assertEquals(
      await RemoveStackResources.execute({
        docker: env.docker,
        composeProject: route.composeProject,
        workspace: route.workspace,
        containers: [container],
        names: { containers: ['web'], networks: [route.network], volumes: ['data'] },
      }),
      { hadProxyRoutes: true },
    );

    assertEquals(
      env.state.requests.filter(({ argv }) => argv[1] !== 'inspect').map(({ argv }) => argv),
      [
        ['network', 'disconnect', route.network, 'ace-proxy'],
        ['rm', '--force', 'web'],
        ['network', 'rm', route.network],
        ['volume', 'rm', 'data'],
      ],
    );
  },
);
