import { assertEquals } from '@std/assert';
import { runWithTrace } from '@/core/trace.ts';
import { Status } from '@/stacks/operations/status.ts';
import { container, contextOf, fakeInspection, tracing } from './fakes.ts';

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

    assertEquals(events, ['Stacks.Status started', 'Stacks.Status completed']);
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
