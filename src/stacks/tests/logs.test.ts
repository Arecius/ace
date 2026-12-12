import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Logs } from '@/stacks/operations/logs.ts';
import { contextOf, fakeCompose, tracing } from './fakes.ts';

const context = contextOf();

Deno.test(
  'Stacks.Logs asks Compose for the tail of one service, or of all, following',
  async () => {
    const { compose, commands } = fakeCompose({ answer: () => ({ truncated: true }) });
    const { trace, events } = tracing();

    assertEquals(
      await runWithTrace(trace, () =>
        Logs.execute({ compose, context, service: 'web', follow: false, tail: 20 }),
      ),
      {
        service: 'web',
        follow: false,
        tail: 20,
        truncated: true,
      },
    );

    assertEquals(events, [
      'Stacks.Logs started',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Docker.FetchComposeLogs started',
      'Docker.FetchComposeLogs completed',
      'Stacks.Logs completed',
    ]);

    await Logs.execute({ compose, context, service: null, follow: true, tail: 0 });

    assertEquals(commands, [
      ['logs', '--tail', '20', 'web'],
      ['logs', '--follow', '--tail', '0'],
    ]);
  },
);

Deno.test('Stacks.Logs rejects a tail that is not a whole number from zero up', async () => {
  const { compose, commands } = fakeCompose();

  for (const tail of [-1, 1.5, Number.NaN]) {
    const rejection = await assertRejects(
      () => Logs.execute({ compose, context, service: null, follow: false, tail }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'arguments_invalid' }]);
  }

  assertEquals(commands, []);
});

Deno.test('Stacks.Logs rejects a service the model does not declare', async () => {
  const { compose, commands } = fakeCompose();

  const rejection = await assertRejects(
    () =>
      Logs.execute({
        compose,
        context,
        service: 'ghost',
        follow: false,
        tail: 10,
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'service_unknown' }]);
  assertEquals(commands, []);
});

Deno.test('Stacks.Logs rejects with the exit code of Compose when it refuses', async () => {
  const { compose } = fakeCompose({ answer: () => ({ exitCode: 1, stderr: 'no such service' }) });

  const rejection = await assertRejects(
    () =>
      Logs.execute({
        compose,
        context,
        service: 'web',
        follow: false,
        tail: 10,
      }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });

  assertEquals(rejection.details, {
    stderr: 'no such service',
    exitCode: 1,
    truncated: false,
    tool: 'docker compose',
  });
});
