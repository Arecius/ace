import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { Inspection } from '@/docker/lib/client.ts';
import { runWithTrace } from '@/core/trace.ts';
import { ResolvePorts } from '@/stacks/operations/resolvePorts.ts';
import { composeProject, contextOf, fakeInspection, tracing } from './fakes.ts';

const { ports } = contextOf({
  ports: {
    web: { service: 'web', target: 3000, variable: 'ACE_PORT_WEB' },
    db: { service: 'db', target: 5432, preferred: 5432 },
  },
}).manifest;

const publishing = {
  Id: 'id-web',
  Config: { Labels: { 'com.docker.compose.service': 'web' } },
  HostConfig: { PortBindings: { '3000/tcp': [{ HostPort: '24567' }] } },
  State: { Status: 'running', ExitCode: 0 },
} as Inspection;

Deno.test(
  'Stacks.ResolvePorts keeps a published port and gives the others a free one',
  async () => {
    const { trace, events } = tracing();

    const resolved = await runWithTrace(trace, () =>
      ResolvePorts.execute({
        inspection: fakeInspection([publishing]),
        probe: (port) => Promise.resolve(port !== 5432),
        ports,
        composeProject,
      }),
    );

    assertEquals(resolved, {
      ports: [
        { key: 'db', port: 5433 },
        { key: 'web', port: 24567 },
      ],
      environment: { ACE_PORT_WEB: '24567' },
    });

    assertEquals(events, [
      'Stacks.ResolvePorts started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Stacks.ResolvePorts completed',
    ]);
  },
);

Deno.test(
  'Stacks.ResolvePorts rejects a bad Compose project name and no ports, together',
  async () => {
    const { trace, events } = tracing();

    const free = { inspection: fakeInspection(), probe: () => Promise.resolve(true) };

    const both = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          ResolvePorts.execute({ ...free, ports: {}, composeProject: 'Bad Name' }),
        ),
      Rejection,
    );

    assertEquals(both.errors, [{ id: 'stack_project_invalid' }, { id: 'ports_required' }]);
    assertEquals(events, ['Stacks.ResolvePorts started', 'Stacks.ResolvePorts rejected']);

    const unnamed = await assertRejects(
      () => ResolvePorts.execute({ ...free, ports, composeProject: '' }),
      Rejection,
    );

    assertEquals(unnamed.errors, [{ id: 'stack_project_invalid' }]);

    const none = await assertRejects(
      () => ResolvePorts.execute({ ...free, ports: {}, composeProject }),
      Rejection,
    );

    assertEquals(none.errors, [{ id: 'ports_required' }]);
  },
);

Deno.test('Stacks.ResolvePorts rejects when no host port is left for a key', async () => {
  const rejection = await assertRejects(
    () =>
      ResolvePorts.execute({
        inspection: fakeInspection(),
        probe: () => Promise.resolve(false),
        ports: { db: { ...ports.db, preferred: 65535 } },
        composeProject,
        containers: [],
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'port_conflict' }]);
});
