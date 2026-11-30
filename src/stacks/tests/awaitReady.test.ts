import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import { AwaitReady } from '@/stacks/operations/awaitReady.ts';
import { composeProject, container, fakeInspection, modelOf, tracing } from './fakes.ts';

const model = modelOf({
  web: { depends_on: { migrate: { condition: 'service_completed_successfully' } } },
  migrate: {},
});

const input = {
  composeProject,
  model,
  runtime: ['migrate', 'web'],
  timeoutMs: 1000,
  pollIntervalMs: 5,
};

Deno.test(
  'Stacks.AwaitReady waits for each service by its kind and gives its readiness',
  async () => {
    const waited: {
      containerId: string;
      expectation: string;
      timeoutMs: number;
      pollIntervalMs: number;
    }[] = [];

    const asked: string[][] = [];

    const inspection = {
      listByLabel: (...argv: string[]) => {
        asked.push(argv);

        return Promise.resolve([container('web'), container('migrate')]);
      },
      waitForReady: (request: (typeof waited)[number]) => {
        waited.push(request);

        return Promise.resolve({
          state: request.containerId === 'id-web' ? 'unverified' : 'ready',
          exitCode: 0,
        });
      },
    } as unknown as DockerInspection;

    const { trace, events } = tracing();

    assertEquals(await runWithTrace(trace, () => AwaitReady.execute({ ...input, inspection })), [
      { service: 'migrate', containerId: 'id-migrate', state: 'ready' },
      { service: 'web', containerId: 'id-web', state: 'unverified' },
    ]);

    assertEquals(asked, [['container', `com.docker.compose.project=${composeProject}`]]);

    assertEquals(
      waited.map(({ containerId, expectation, pollIntervalMs }) => [
        containerId,
        expectation,
        pollIntervalMs,
      ]),
      [
        ['id-migrate', 'oneshot', 5],
        ['id-web', 'daemon', 5],
      ],
    );

    assertEquals(
      waited.every(({ timeoutMs }) => timeoutMs > 0 && timeoutMs <= 1000),
      true,
    );

    assertEquals(events, ['Stacks.AwaitReady started', 'Stacks.AwaitReady completed']);
  },
);

Deno.test('Stacks.AwaitReady gives nothing for no services', async () => {
  const inspection = fakeInspection([container('web')]);

  assertEquals(await AwaitReady.execute({ ...input, inspection, runtime: [] }), []);
});

Deno.test('Stacks.AwaitReady rejects when a service has no container', async () => {
  const inspection = fakeInspection([container('web')]);
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => AwaitReady.execute({ ...input, inspection })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'container_missing' }]);
  assertEquals(events, ['Stacks.AwaitReady started', 'Stacks.AwaitReady rejected']);
});
