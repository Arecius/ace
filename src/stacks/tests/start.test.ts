import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Start } from '@/stacks/operations/start.ts';
import { contextOf, fakeCompose, tracing } from './fakes.ts';

const context = contextOf();

Deno.test('Stacks.Start runs compose up attached for the named services', async () => {
  const { compose, commands } = fakeCompose();
  const { trace, events } = tracing();

  assertEquals(
    await runWithTrace(trace, () => Start.execute({ compose, context, services: ['db'] })),
    { exitCode: 0 },
  );

  assertEquals(commands, [['up', 'db']]);
  assertEquals(events, [
    'Stacks.Start started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.StartComposeServices started',
    'Docker.StartComposeServices completed',
    'Stacks.Start completed',
  ]);
});

Deno.test('Stacks.Start rejects an unknown service before Compose runs', async () => {
  const { compose, commands } = fakeCompose();
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Start.execute({ compose, context, services: ['ghost'] })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'service_unknown' }]);
  assertEquals(commands, []);
  assertEquals(events, [
    'Stacks.Start started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Stacks.Start rejected',
  ]);
});

Deno.test('Stacks.Start rejects with what Compose said when it ends with an error', async () => {
  const { compose } = fakeCompose({ answer: () => ({ exitCode: 3, stderr: 'web exited' }) });

  const rejection = await assertRejects(
    () => Start.execute({ compose, context, services: [] }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 3 });

  assertEquals(rejection.details, {
    stderr: 'web exited',
    exitCode: 3,
    truncated: false,
    tool: 'docker compose',
  });
});
