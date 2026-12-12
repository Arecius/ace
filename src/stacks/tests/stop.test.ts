import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Stop } from '@/stacks/operations/stop.ts';
import { contextOf, fakeCompose } from './fakes.ts';

const context = contextOf();

function stopping({ exitCode = 0, refusal = null as string | null } = {}) {
  const events: string[] = [];

  const { compose, commands } = fakeCompose({
    refusal,
    answer: () => ({ exitCode, stderr: exitCode ? 'no such container' : '' }),
  });

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: ({ operation, event }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { compose, trace, commands, events };
}

Deno.test('Stacks.Stop stops the named services, or every declared one', async () => {
  const named = stopping();

  assertEquals(
    await runWithTrace(named.trace, () =>
      Stop.execute({ compose: named.compose, context, services: ['db'] }),
    ),
    { services: ['db'] },
  );

  assertEquals(named.commands, [['stop', 'db']]);
  assertEquals(named.events, [
    'Stacks.Stop started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.StopComposeServices started',
    'Docker.StopComposeServices completed',
    'Stacks.Stop completed',
  ]);

  const all = stopping();

  assertEquals(await Stop.execute({ compose: all.compose, context, services: [] }), {
    services: ['web', 'db'],
  });

  assertEquals(all.commands, [['stop']]);
});

Deno.test(
  'Stacks.Stop rejects a service the model does not declare before Compose runs',
  async () => {
    const { compose, trace, commands, events } = stopping();

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () => Stop.execute({ compose, context, services: ['web', 'ghost'] })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'service_unknown' }]);
    assertEquals(commands, []);
    assertEquals(events, [
      'Stacks.Stop started',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Stacks.Stop rejected',
    ]);
  },
);

Deno.test('Stacks.Stop passes on the refusal of the Compose model and of Compose', async () => {
  const unprepared = stopping({ refusal: 'compose_output_invalid' });

  const invalid = await assertRejects(
    () => Stop.execute({ compose: unprepared.compose, context, services: [] }),
    Rejection,
  );

  assertEquals(invalid.errors, [{ id: 'compose_output_invalid' }]);
  assertEquals(unprepared.commands, []);

  const refusing = stopping({ exitCode: 1 });

  const refused = await assertRejects(
    () => Stop.execute({ compose: refusing.compose, context, services: ['web'] }),
    Rejection,
  );

  assertEquals(refused.errors, [{ id: 'compose_failed' }]);
  assertEquals(refused.fields, { childExitCode: 1 });
  assertEquals(refused.details, {
    stderr: 'no such container',
    exitCode: 1,
    truncated: false,
    tool: 'docker compose',
  });
});
