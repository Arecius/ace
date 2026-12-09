import { assertEquals } from '@std/assert';
import { runWithTrace } from '@/core/trace.ts';
import { Status } from '@/stacks/operations/status.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { endpointVariableName } from '@/projects/lib/validation.ts';
import { resolveEndpoints } from '@/stacks/lib/endpointUrls.ts';
import { Open } from '@/stacks/operations/open.ts';
import { composeProject, container, contextOf, fakeInspection, tracing } from './fakes.ts';

Deno.test(
  'Stacks.Status lists the default services and the ones that have a container',
  async () => {
    const { trace, events } = tracing();

    const inspection = fakeInspection([
      container('db', { Status: 'running', ExitCode: 0, Health: { Status: 'healthy' } }),
      container('migrate', { Status: 'exited', ExitCode: 0 }),
      container('worker', { Status: 'dead', ExitCode: 137 }),
    ]);

    const context = contextOf({}, { runningVariant: { name: 'debug', set: { LOG: '1' } } });

    assertEquals(await runWithTrace(trace, () => Status.execute({ inspection, context })), {
      variant: { name: 'debug', set: { LOG: '1' } },
      services: [
        { service: 'web', containerId: null, state: 'absent', exitCode: null },
        { service: 'db', containerId: 'id-db', state: 'healthy', exitCode: 0 },
        { service: 'migrate', containerId: 'id-migrate', state: 'exited', exitCode: 0 },
        { service: 'worker', containerId: 'id-worker', state: 'exited', exitCode: 137 },
      ],
    });

    assertEquals(events, [
      'Stacks.Status started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Stacks.Status completed',
    ]);
  },
);

Deno.test('Stacks.Status says no variant when the stack has no container', async () => {
  const status = await Status.execute({
    inspection: fakeInspection(),
    context: contextOf(),
  });

  assertEquals(status, {
    variant: { name: null, set: {} },
    services: [{ service: 'web', containerId: null, state: 'absent', exitCode: null }],
  });
});

const declared = {
  ports: {
    web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' },
    admin: { service: 'admin', target: 3000, variable: 'ACE_PORT_ADMIN' },
  },
  endpoints: {
    web: { service: 'web', port: 'web', domain: true },
    admin: { service: 'admin', port: 'admin' },
  },
};

// A context whose endpoints and variables are resolved as `Stacks.Derive` does.
function serving() {
  const context = contextOf(declared);

  const endpoints = resolveEndpoints(
    context.manifest,
    [
      { key: 'web', port: 8080 },
      { key: 'admin', port: 8081 },
    ],
    'feature',
  );

  const environment = Object.fromEntries(
    endpoints.map(({ key, url }) => [endpointVariableName(key), url]),
  );

  return { ...context, endpoints, environment };
}

const proxyOn = (network: string) =>
  ({
    inspect: () =>
      Promise.resolve({
        State: { Status: 'running' },
        NetworkSettings: { Networks: { [network]: {} } },
      }),
  }) as unknown as Docker;

Deno.test(
  'Stacks.Status gives the URL of each endpoint whose service runs, as open does',
  async () => {
    const context = serving();

    const inspection = fakeInspection([
      container('web'),
      container('admin', { Status: 'exited', ExitCode: 0 }),
    ]);

    const routed = await Status.execute({
      inspection,
      context,
      docker: proxyOn(`${composeProject}_default`),
    });

    const opened = await Open.execute({ context, endpoint: 'web' });

    assertEquals(
      routed.endpoints?.map(({ key, url, domain }) => ({ key, url, domain })),
      [{ key: 'web', url: opened.url, domain: 'web.shop-feature.localhost' }],
    );

    const unrouted = await Status.execute({
      inspection,
      context,
      docker: proxyOn('other_default'),
    });

    assertEquals(unrouted.endpoints?.[0].domain, null);

    const down = await Status.execute({ inspection: fakeInspection(), context });

    assertEquals(Object.hasOwn(down, 'endpoints'), false);
  },
);
