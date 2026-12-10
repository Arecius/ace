import { assertEquals } from '@std/assert';
import { createDocker, createDockerInspection } from '@/docker/docker.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { probeFreeOnAllInterfaces, ResolvePorts } from '@/stacks/operations/resolvePorts.ts';
import { outcome } from './helpers/fakeDocker.ts';
import { bindsEverywhere } from './helpers/ports.ts';
import { resultOf } from './helpers/result.ts';

type FakeContainer = {
  id: string;
  service: string;
  bindings: Record<string, { HostPort: string }[] | null>;
  status?: string;
};

// Docker with the given containers; only `ps` by label and `container inspect` are served.
function dockerWith(containers: FakeContainer[], requests: ProcessRequest[] = []): ProcessRunner {
  function respond(argv: string[]): ProcessOutcome {
    if (argv[0] === 'ps') {
      const label = argv[argv.indexOf('--filter') + 1];

      return outcome({
        stdout:
          label === 'label=com.docker.compose.project=ace-shop-default-abcd1234'
            ? containers.map((container) => `${container.id}\n`).join('')
            : '',
      });
    }

    const container = containers.find((entry) => entry.id === argv[argv.length - 1]);

    if (argv[0] === 'container' && argv[1] === 'inspect' && container) {
      return outcome({
        stdout: JSON.stringify([
          {
            Id: container.id,
            Config: { Labels: { 'com.docker.compose.service': container.service } },
            HostConfig: { PortBindings: container.bindings },
            State: { Status: container.status ?? 'running', ExitCode: 0 },
          },
        ]),
      });
    }

    return outcome({ exitCode: 125, stderr: `unexpected docker call: ${argv.join(' ')}` });
  }

  return {
    run(request: ProcessRequest): Promise<ProcessOutcome> {
      requests.push(request);

      return Promise.resolve(respond(request.argv));
    },
  };
}

const manifest = ManifestSchema.parse({
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['web'] },
  ports: {
    web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB', preferred: 3000 },
    db: { service: 'db', target: 5432, variable: 'ACE_PORT_DB', preferred: 3000 },
    cache: { service: 'cache', target: 6379, variable: 'ACE_PORT_CACHE' },
  },
});

const composeProject = 'ace-shop-default-abcd1234';

function resolver(containers: FakeContainer[], busy: number[] = []) {
  const controller = new AbortController();
  const events: Record<string, unknown>[] = [];

  const trace: Trace = {
    invocationId: 'invocation',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: (event) => {
      events.push(event);
    },
  };

  const docker = createDocker({ runner: dockerWith(containers), signal: controller.signal });

  const deps = {
    inspection: createDockerInspection({ docker, signal: controller.signal }),
    probe: (port: number) => Promise.resolve(!busy.includes(port)),
  };

  return { deps, trace, events };
}

function only(keys: string[]) {
  return Object.fromEntries(Object.entries(manifest.ports).filter(([key]) => keys.includes(key)));
}

Deno.test('a port already published by a container of the project is reused', async () => {
  const { deps } = resolver(
    [{ id: 'c1', service: 'web', bindings: { '3000/tcp': [{ HostPort: '24567' }] } }],
    [3000],
  );

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result, {
    success: true,
    data: {
      ports: [{ key: 'web', port: 24567 }],
      environment: { ACE_PORT_WEB: '24567' },
    },
    errors: [],
  });
});

Deno.test('a stopped container of another service or target does not donate its port', async () => {
  const { deps } = resolver([
    { id: 'c1', service: 'db', bindings: { '3000/tcp': [{ HostPort: '24567' }] } },
    { id: 'c2', service: 'web', bindings: { '9999/tcp': [{ HostPort: '24568' }] } },
  ]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3000 }]);
});

Deno.test(
  'a stopped container donates its published port when the probe says it is free',
  async () => {
    const { deps } = resolver([
      {
        id: 'c1',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort: '24567' }] },
        status: 'exited',
      },
    ]);

    const result = await resultOf(() =>
      ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
    );

    assertEquals(result.success && result.data.ports, [{ key: 'web', port: 24567 }]);
  },
);

Deno.test('a stopped container whose port is now held by someone else is not reused', async () => {
  const { deps } = resolver(
    [
      {
        id: 'c1',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort: '24567' }] },
        status: 'exited',
      },
    ],
    [24567],
  );

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3000 }]);
});

Deno.test('a taken stopped port and a taken preferred port give the next free port', async () => {
  const { deps } = resolver(
    [
      {
        id: 'c1',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort: '24567' }] },
        status: 'exited',
      },
    ],
    [24567, 3000],
  );

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3001 }]);
});

Deno.test('a running container keeps its port even when the probe says it is taken', async () => {
  const { deps } = resolver(
    [{ id: 'c1', service: 'web', bindings: { '3000/tcp': [{ HostPort: '24567' }] } }],
    [24567],
  );

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 24567 }]);
});

Deno.test('the next stopped container is tried when the first one port is taken', async () => {
  const { deps } = resolver(
    [
      {
        id: 'c1',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort: '24002' }] },
        status: 'exited',
      },
      {
        id: 'c2',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort: '24009' }] },
        status: 'exited',
      },
    ],
    [24002],
  );

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 24009 }]);
});

Deno.test('the preferred port is used when it is free', async () => {
  const { deps } = resolver([]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3000 }]);
});

Deno.test('a taken preferred port gives the next free port', async () => {
  const { deps } = resolver([], [3000, 3001]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3002 }]);
});

Deno.test('a port without a preferred value starts at 20000', async () => {
  const { deps } = resolver([], [20000]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['cache']), composeProject }),
  );

  assertEquals(result.success && result.data.environment, { ACE_PORT_CACHE: '20001' });
});

Deno.test('two keys never get the same port, even when both prefer it', async () => {
  const { deps } = resolver([]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web', 'db']), composeProject }),
  );

  assertEquals(result, {
    success: true,
    data: {
      ports: [
        { key: 'db', port: 3000 },
        { key: 'web', port: 3001 },
      ],
      environment: { ACE_PORT_DB: '3000', ACE_PORT_WEB: '3001' },
    },
    errors: [],
  });
});

Deno.test('a reused port is never handed to another key', async () => {
  const { deps } = resolver([
    { id: 'c1', service: 'web', bindings: { '3000/tcp': [{ HostPort: '3001' }] } },
  ]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web', 'db']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [
    { key: 'db', port: 3000 },
    { key: 'web', port: 3001 },
  ]);
});

Deno.test('a missing compose project is rejected before touching Docker', async () => {
  const { deps, trace, events } = resolver([]);

  const result = await resultOf(() =>
    runWithTrace(trace, () =>
      ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject: '' }),
    ),
  );

  assertEquals(result, { success: false, errors: [{ id: 'stack_project_invalid' }] });
  assertEquals(
    events.map((event) => [event.operation, event.event]),
    [
      ['Stacks.ResolvePorts', 'started'],
      ['Stacks.ResolvePorts', 'rejected'],
    ],
  );
});

const twin = { service: 'web', target: 3000, protocol: 'tcp' as const };

Deno.test('two port keys for the same service, target and protocol are an invalid manifest', () => {
  const duplicated = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    ports: {
      a: { ...twin, variable: 'ACE_PORT_A' },
      b: { ...twin, variable: 'ACE_PORT_B' },
    },
  });

  assertEquals(validateReferences(duplicated), ['port_invalid']);
});

Deno.test('the same target on tcp and udp are distinct ports', async () => {
  const { deps } = resolver([
    {
      id: 'c1',
      service: 'web',
      bindings: { '3000/tcp': [{ HostPort: '24001' }], '3000/udp': [{ HostPort: '24002' }] },
    },
  ]);

  const ports = {
    tcp: { ...twin, variable: 'ACE_PORT_TCP', host: '127.0.0.1' as const },
    udp: {
      ...twin,
      protocol: 'udp' as const,
      variable: 'ACE_PORT_UDP',
      host: '127.0.0.1' as const,
    },
  };

  const result = await resultOf(() => ResolvePorts.execute({ ...deps, ports, composeProject }));

  assertEquals(result.success && result.data.ports, [
    { key: 'tcp', port: 24001 },
    { key: 'udp', port: 24002 },
  ]);
});

Deno.test('one reused host port is never handed to two keys', async () => {
  const { deps } = resolver([
    { id: 'c1', service: 'web', bindings: { '3000/tcp': [{ HostPort: '24001' }] } },
  ]);

  const ports = {
    a: { ...twin, variable: 'ACE_PORT_A', host: '127.0.0.1' as const },
    b: { ...twin, variable: 'ACE_PORT_B', host: '127.0.0.1' as const },
  };

  const result = await resultOf(() => ResolvePorts.execute({ ...deps, ports, composeProject }));

  assertEquals(result.success && result.data.ports, [
    { key: 'a', port: 24001 },
    { key: 'b', port: 20000 },
  ]);
});

Deno.test('a running container wins over a stopped one, then the lowest host port', async () => {
  const { deps } = resolver([
    { id: 'c2', service: 'web', bindings: { '3000/tcp': [{ HostPort: '24009' }] } },
    { id: 'c3', service: 'web', bindings: { '3000/tcp': [{ HostPort: '24005' }] } },
    {
      id: 'c1',
      service: 'web',
      bindings: { '3000/tcp': [{ HostPort: '24001' }] },
      status: 'exited',
    },
  ]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 24005 }]);
});

Deno.test('the lowest host port wins among stopped containers too', async () => {
  const { deps } = resolver([
    {
      id: 'c1',
      service: 'web',
      bindings: { '3000/tcp': [{ HostPort: '24009' }] },
      status: 'exited',
    },
    {
      id: 'c2',
      service: 'web',
      bindings: { '3000/tcp': [{ HostPort: '24002' }] },
      status: 'exited',
    },
  ]);

  const result = await resultOf(() =>
    ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
  );

  assertEquals(result.success && result.data.ports, [{ key: 'web', port: 24002 }]);
});

Deno.test('bindings with an empty, null or zero host port are ignored', async () => {
  for (const HostPort of ['', null, '0']) {
    const { deps } = resolver([
      {
        id: 'c1',
        service: 'web',
        bindings: { '3000/tcp': [{ HostPort } as unknown as { HostPort: string }] },
      },
    ]);

    const result = await resultOf(() =>
      ResolvePorts.execute({ ...deps, ports: only(['web']), composeProject }),
    );

    assertEquals(result.success && result.data.ports, [{ key: 'web', port: 3000 }]);
  }
});

Deno.test('an empty ports map is rejected as required', async () => {
  const { deps } = resolver([]);

  assertEquals(await resultOf(() => ResolvePorts.execute({ ...deps, ports: {}, composeProject })), {
    success: false,
    errors: [{ id: 'ports_required' }],
  });
});

Deno.test('the default probe sees a port held on 0.0.0.0 as taken', async () => {
  const holder = Deno.listen({ hostname: '0.0.0.0', port: 0 });

  try {
    const { port } = holder.addr as Deno.NetAddr;

    assertEquals(await probeFreeOnAllInterfaces(port, 'tcp'), false);
  } finally {
    holder.close();
  }
});

Deno.test('the default probe reports a released port as free', async () => {
  // The port is one this test held and released itself, so nobody takes it between the choice
  // and the hold; a port another program holds on another address is skipped, not the probe's doing.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const port = releasedPort();

    if (await probeFreeOnAllInterfaces(port, 'tcp')) {
      return;
    }

    // If the port is still free everywhere right after the probe said busy, the probe itself failed.
    if (bindsEverywhere(port, ['tcp'])) {
      assertEquals(false, true, `probe reported free port ${port} as busy`);
    }
  }

  throw new Error('another process took every released port before the probe ran');
});

function releasedPort(): number {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const holder = Deno.listen({ hostname: '0.0.0.0', port: 0 });
    const { port } = holder.addr as Deno.NetAddr;

    holder.close();

    if (bindsEverywhere(port, ['tcp'])) {
      return port;
    }
  }

  throw new Error('no released port is free on every interface after 20 tries');
}
