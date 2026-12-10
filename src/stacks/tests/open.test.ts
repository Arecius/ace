import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Open } from '@/stacks/operations/open.ts';
import { contextOf, tracing } from './fakes.ts';

const endpoints = {
  ports: { web: { service: 'web', target: 3000 }, admin: { service: 'web', target: 8080 } },
  endpoints: {
    web: { service: 'web', port: 'web' },
    admin: { service: 'web', port: 'admin' },
  },
};

const environment = { ACE_URL_WEB: 'http://127.0.0.1:20001/' };

Deno.test('Stacks.Open gives the URL of the named endpoint, or of the default one', async () => {
  const context = contextOf(
    { ...endpoints, defaults: { services: ['web'], endpoint: 'web' } },
    { environment },
  );

  const { trace, events } = tracing();

  assertEquals(await runWithTrace(trace, () => Open.execute({ context, endpoint: null })), {
    endpoint: 'web',
    url: 'http://127.0.0.1:20001/',
  });

  assertEquals(events, [
    'Stacks.Open started',
    'Projects.FetchEndpointUrl started',
    'Projects.FetchEndpointUrl completed',
    'Stacks.Open completed',
  ]);

  assertEquals(await Open.execute({ context, endpoint: 'web' }), {
    endpoint: 'web',
    url: 'http://127.0.0.1:20001/',
  });
});

Deno.test('Stacks.Open rejects an endpoint ace.yaml does not declare, or none at all', async () => {
  const context = contextOf(endpoints, { environment });
  const { trace, events } = tracing();

  const undeclared = await assertRejects(
    () => runWithTrace(trace, () => Open.execute({ context, endpoint: 'ghost' })),
    Rejection,
  );

  assertEquals(undeclared.errors, [{ id: 'endpoint_unknown' }]);
  assertEquals(events, ['Stacks.Open started', 'Stacks.Open rejected']);

  const unnamed = await assertRejects(() => Open.execute({ context, endpoint: null }), Rejection);

  assertEquals(unnamed.errors, [{ id: 'endpoint_unknown' }]);
});

Deno.test('Stacks.Open rejects an endpoint that has no URL in the environment', async () => {
  const context = contextOf(endpoints, { environment });

  const rejection = await assertRejects(
    () => Open.execute({ context, endpoint: 'admin' }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'endpoint_unavailable' }]);
});
