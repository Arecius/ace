import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Restart } from '@/stacks/operations/restart.ts';
import { contextOf, fakeCompose, tracing } from './fakes.ts';

const context = contextOf();

Deno.test('Stacks.Restart restarts the named services, or every declared one', async () => {
  const named = fakeCompose();
  const { trace, events } = tracing();

  assertEquals(
    await runWithTrace(trace, () =>
      Restart.execute({ compose: named.compose, context, services: ['db'] }),
    ),
    { services: ['db'] },
  );

  assertEquals(named.commands, [['restart', 'db']]);
  assertEquals(events, [
    'Stacks.Restart started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.RestartComposeServices started',
    'Docker.RestartComposeServices completed',
    'Stacks.Restart completed',
  ]);

  const all = fakeCompose();

  assertEquals(await Restart.execute({ compose: all.compose, context, services: [] }), {
    services: ['web', 'db'],
  });

  assertEquals(all.commands, [['restart']]);
});

Deno.test('Stacks.Restart rejects an unknown service before Compose runs', async () => {
  const { compose, commands } = fakeCompose();

  const rejection = await assertRejects(
    () =>
      Restart.execute({
        compose,
        context,
        services: ['web', 'ghost'],
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'service_unknown' }]);
  assertEquals(commands, []);
});

Deno.test('Stacks.Restart rejects with what Compose said when it refuses', async () => {
  const { compose } = fakeCompose({ answer: () => ({ exitCode: 1, stderr: 'no container' }) });

  const rejection = await assertRejects(
    () => Restart.execute({ compose, context, services: [] }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });

  assertEquals(rejection.details, {
    stderr: 'no container',
    exitCode: 1,
    truncated: false,
    tool: 'docker compose',
  });
});
