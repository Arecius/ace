import { assertEquals, assertRejects } from '@std/assert';
import type { Notice } from '@/core/notice.ts';
import { Rejection } from '@/core/operation.ts';
import type { Inspection } from '@/docker/docker.ts';
import { reachesDebugPort } from '@/stacks/lib/debuggers.ts';
import { FetchDebugTerminal } from '@/stacks/operations/fetchDebugTerminal.ts';
import { DebugAttach } from '@/stacks/operations/debug/attach.ts';
import { DebugFetch } from '@/stacks/operations/debug/fetch.ts';
import { container, contextOf, fakeCompose, fakeInspection, modelOf } from './fakes.ts';

const manifest = {
  ports: {
    web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' },
    inspector: { service: 'api', target: 9229, variable: 'ACE_PORT_INSPECTOR' },
  },
  variants: { debug: { variables: { API_DEBUG: '1' } } },
  debug: {
    web: { terminal: true },
    api: { port: 'inspector', variant: 'debug' },
    worker: { terminal: true, port: 'inspector' },
  },
};

const ports = [
  { key: 'web', port: 8080 },
  { key: 'inspector', port: 9300 },
];

const debugVariant = { name: 'debug', set: {} };

const terminalModel = modelOf({
  web: {
    tty: true,
    stdin_open: true,
    ports: [{ target: 80, published: '8080', host_ip: '127.0.0.1' }],
  },
  api: { ports: [{ target: 9229, published: '9300', host_ip: '127.0.0.1' }] },
  worker: {},
});

// A task container of the service, which is not the service itself.
function taskContainer(service: string): Inspection {
  const made = container(service);

  return {
    ...made,
    Config: { Labels: { ...made.Config?.Labels, 'com.docker.compose.oneoff': 'True' } },
  } as Inspection;
}

async function rejectionOf(run: () => Promise<unknown>) {
  const rejection = await assertRejects(run, Rejection);

  return rejection.errors;
}

Deno.test('Debug.Fetch lists every declared debugger as the stack has it now', async () => {
  const asked: number[] = [];

  const reaches = (port: number) => {
    asked.push(port);

    return Promise.resolve(false);
  };

  const listed = await DebugFetch.execute({
    inspection: fakeInspection([container('web'), container('worker'), taskContainer('api')]),
    context: contextOf(manifest, { ports, runningVariant: { name: null, set: {} } }),
    service: null,
    reaches,
  });

  assertEquals(listed, {
    debuggers: [
      {
        service: 'web',
        running: true,
        terminal: true,
        address: null,
        listening: null,
        variant: null,
        variantActive: null,
      },
      {
        service: 'api',
        running: false,
        terminal: false,
        address: { host: '127.0.0.1', port: 9300 },
        listening: null,
        variant: 'debug',
        variantActive: false,
      },
      {
        service: 'worker',
        running: true,
        terminal: true,
        address: { host: '127.0.0.1', port: 9300 },
        listening: false,
        variant: null,
        variantActive: null,
      },
    ],
  });

  // Only a running service with an address is tried.
  assertEquals(asked, [9300]);
});

Deno.test('Debug.Fetch gives the named debugger when it is ready', async () => {
  const fetched = await DebugFetch.execute({
    inspection: fakeInspection([container('api')]),
    context: contextOf(manifest, { ports, runningVariant: debugVariant }),
    service: 'api',
    reaches: () => Promise.resolve(true),
  });

  assertEquals(fetched, {
    debuggers: [
      {
        service: 'api',
        running: true,
        terminal: false,
        address: { host: '127.0.0.1', port: 9300 },
        listening: true,
        variant: 'debug',
        variantActive: true,
      },
    ],
  });
});

Deno.test('Debug.Fetch refuses a named service that cannot be debugged now', async () => {
  const fetch = (service: string, overrides: Parameters<typeof contextOf>[1], running: string[]) =>
    rejectionOf(() =>
      DebugFetch.execute({
        inspection: fakeInspection(running.map((name) => container(name))),
        context: contextOf(manifest, { ports, ...overrides }),
        service,
        reaches: () => Promise.reject(new Error('no port is tried before the refusal')),
      }),
    );

  assertEquals(await fetch('db', {}, ['db']), [{ id: 'debug_service_unknown', service: 'db' }]);

  assertEquals(await fetch('web', {}, []), [{ id: 'debug_service_not_running', service: 'web' }]);

  // The variant comes first: a stack that is down is started with it.
  assertEquals(await fetch('api', { runningVariant: null }, []), [
    { id: 'debug_variant_inactive', service: 'api', variant: 'debug', running: 'none' },
  ]);

  assertEquals(await fetch('api', { runningVariant: { name: 'online', set: {} } }, ['api']), [
    { id: 'debug_variant_inactive', service: 'api', variant: 'debug', running: 'online' },
  ]);

  assertEquals(await fetch('api', { runningVariant: debugVariant }, []), [
    { id: 'debug_service_not_running', service: 'api' },
  ]);
});

// The stack as it is read before attaching, and then after the terminal is left.
function inspecting(before: Inspection[], after: Inspection[] = before) {
  const reads = [before, after];

  return {
    listByLabel: () => Promise.resolve(reads.shift() ?? after),
  } as unknown as Parameters<typeof DebugAttach.execute>[0]['inspection'];
}

function numbered(service: string, number: number): Inspection {
  const made = container(service);

  return {
    ...made,
    Config: {
      Labels: { ...made.Config?.Labels, 'com.docker.compose.container-number': String(number) },
    },
  } as Inspection;
}

Deno.test('Debug.Attach hands the terminal to the container of the service', async () => {
  // Compose calls a detach an error; the service still runs, so it was one.
  const first = fakeCompose({ model: terminalModel, answer: () => ({ exitCode: 1 }) });
  const notices: Notice[] = [];

  const attached = await DebugAttach.execute({
    compose: first.compose,
    inspection: inspecting([container('web')]),
    context: contextOf(manifest, { ports }),
    service: 'web',
    index: null,
    notice: (notice) => notices.push(notice),
  });

  assertEquals(attached, { service: 'web', running: true });
  assertEquals(first.commands, [['attach', 'web']]);
  assertEquals(notices, [{ id: 'debug_attaching', service: 'web', address: null }]);

  // A service that runs several containers, and declares a port too; it ended while attached.
  const third = fakeCompose({
    model: modelOf({
      ...terminalModel.services,
      worker: { tty: true, stdin_open: true },
    }),
  });

  const ended = await DebugAttach.execute({
    compose: third.compose,
    inspection: inspecting([numbered('worker', 1), numbered('worker', 3)], []),
    context: contextOf(manifest, { ports }),
    service: 'worker',
    index: 3,
    notice: (notice) => notices.push(notice),
  });

  assertEquals(ended, { service: 'worker', running: false });
  assertEquals(third.commands, [['attach', '--index', '3', 'worker']]);

  assertEquals(notices[1], {
    id: 'debug_attaching',
    service: 'worker',
    address: '127.0.0.1:9300',
  });
});

Deno.test('Debug.Attach refuses before Compose attaches to anything', async () => {
  const attach = async (
    service: string,
    running: string[],
    { model = terminalModel, index = null as number | null } = {},
  ): Promise<{ errors: unknown; commands: string[][] }> => {
    const { compose, commands } = fakeCompose({ model });

    const errors = await rejectionOf(() =>
      DebugAttach.execute({
        compose,
        inspection: inspecting(running.map((name) => container(name))),
        context: contextOf(manifest, { ports, runningVariant: debugVariant }),
        service,
        index,
      }),
    );

    return { errors, commands };
  };

  assertEquals(await attach('db', ['db']), {
    errors: [{ id: 'debug_service_unknown', service: 'db' }],
    commands: [],
  });

  assertEquals(await attach('api', ['api']), {
    errors: [{ id: 'debug_terminal_undeclared', service: 'api' }],
    commands: [],
  });

  assertEquals(await attach('web', []), {
    errors: [{ id: 'debug_service_not_running', service: 'web' }],
    commands: [],
  });

  assertEquals(await attach('web', ['web'], { index: 2 }), {
    errors: [{ id: 'debug_index_unknown', service: 'web', index: 2 }],
    commands: [],
  });

  // Declared in ace.yaml, but the Compose service has only half a terminal.
  assertEquals(
    await attach('web', ['web'], {
      model: modelOf({
        ...terminalModel.services,
        web: { ...terminalModel.services.web, stdin_open: false },
      }),
    }),
    {
      errors: [{ id: 'debug_terminal_missing', service: 'web' }],
      commands: [],
    },
  );
});

Deno.test(
  'Stacks.FetchDebugTerminal chooses a named service with a terminal when the command has one',
  async () => {
    const context = contextOf(manifest);

    const cases = [
      { service: 'web', atTerminal: true },
      { service: 'web', atTerminal: false },
      { service: 'api', atTerminal: true },
      { service: 'missing', atTerminal: true },
      { service: null, atTerminal: true },
    ];

    assertEquals(
      await Promise.all(
        cases.map((input) => FetchDebugTerminal.execute({ manifest: context.manifest, ...input })),
      ),
      ['web', null, null, null, null],
    );
  },
);

Deno.test('a debug port is reached while something listens on it, and not after', async () => {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const { port } = listener.addr as Deno.NetAddr;

  assertEquals(await reachesDebugPort(port), true);
  listener.close();
  assertEquals(await reachesDebugPort(port), false);
});
