import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { ComposeCommand } from '@/stacks/operations/composeCommand.ts';
import { contextOf, fakeCompose, tracing } from './fakes.ts';

const context = contextOf();

Deno.test('Stacks.Compose hands the arguments to Compose as they are', async () => {
  const { compose, commands } = fakeCompose();
  const { trace, events } = tracing();

  assertEquals(
    await runWithTrace(trace, () =>
      ComposeCommand.execute({ compose, context, argv: ['ps', '--all'] }),
    ),
    { exitCode: 0 },
  );

  assertEquals(commands, [['ps', '--all']]);
  assertEquals(events, [
    'Stacks.Compose started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.ComposePassthrough started',
    'Docker.ComposePassthrough completed',
    'Stacks.Compose completed',
  ]);
});

Deno.test('Stacks.Compose rejects with the exit code of a command that failed', async () => {
  const { compose } = fakeCompose({ answer: () => ({ exitCode: 17, stderr: 'not kept' }) });
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        ComposeCommand.execute({ compose, context, argv: ['exec', 'web'] }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'compose_command_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 17 });

  assertEquals(rejection.details, {
    stderr: '',
    exitCode: 17,
    truncated: false,
    tool: 'docker compose',
  });

  assertEquals(events, [
    'Stacks.Compose started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Docker.ComposePassthrough started',
    'Docker.ComposePassthrough completed',
    'Stacks.Compose rejected',
  ]);
});
