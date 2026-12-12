import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { ComposeInvocation } from '@/docker/docker.ts';
import { Launch } from '@/stacks/operations/launch.ts';
import { container, contextOf, fakeCompose, fakeInspection, modelOf, tracing } from './fakes.ts';

const context = contextOf();
const model = modelOf({ web: {} });
const conflict = { exitCode: 1, stderr: 'Conflict. The container name "/web" is already in use' };

function launching({
  answers = [] as ({ exitCode?: number; stderr?: string } | undefined)[],
  containers = [] as ReturnType<typeof container>[],
} = {}) {
  const { trace, events } = tracing();
  let attempts = 0;

  const { compose, commands } = fakeCompose({
    model,
    answer: () => {
      attempts += 1;

      return answers[attempts - 1];
    },
  });

  const input = {
    compose,
    inspection: fakeInspection(containers),
    context,
    prepared: { model, directory: '/work/shop', environment: {} } as unknown as ComposeInvocation,
    roots: ['web'],
    runtime: ['web'],
    conflictRetryMs: 0,
  };

  return { input, commands, trace, events };
}

const rejectionOf = (stack: ReturnType<typeof launching>) =>
  assertRejects(() => runWithTrace(stack.trace, () => Launch.execute(stack.input)), Rejection);

Deno.test(
  'Stacks.Launch starts the roots detached and asks nothing more when Compose agrees',
  async () => {
    const stack = launching();

    await runWithTrace(stack.trace, () => Launch.execute(stack.input));

    assertEquals(stack.commands, [['up', '-d', 'web']]);
    assertEquals(stack.events, [
      'Stacks.Launch started',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Stacks.Launch completed',
    ]);
  },
);

Deno.test(
  'Stacks.Launch rejects with the exit code and the words of a Compose that refuses',
  async () => {
    const stack = launching({ answers: [{ exitCode: 2, stderr: 'no such image' }] });
    const rejection = await rejectionOf(stack);

    assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
    assertEquals(rejection.fields, { childExitCode: 2 });
    assertEquals(rejection.details, {
      stderr: 'no such image',
      exitCode: 2,
      truncated: false,
      tool: 'docker compose',
    });

    assertEquals(stack.commands, [['up', '-d', 'web']]);
    assertEquals(stack.events, [
      'Stacks.Launch started',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Stacks.Launch rejected',
    ]);
  },
);

Deno.test(
  'Stacks.Launch tries a name conflict once more and goes on when it then works',
  async () => {
    const stack = launching({ answers: [conflict] });

    await runWithTrace(stack.trace, () => Launch.execute(stack.input));

    assertEquals(stack.commands, [
      ['up', '-d', 'web'],
      ['up', '-d', 'web'],
    ]);

    assertEquals(stack.events, [
      'Stacks.Launch started',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Stacks.Launch completed',
    ]);
  },
);

Deno.test('Stacks.Launch rejects with stack_start_conflict when the names stay taken', async () => {
  const stack = launching({ answers: [conflict, conflict] });
  const rejection = await rejectionOf(stack);

  assertEquals(rejection.errors, [{ id: 'stack_start_conflict' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });
  assertEquals(rejection.details?.stderr, conflict.stderr);

  assertEquals(stack.commands, [
    ['up', '-d', 'web'],
    ['up', '-d', 'web'],
  ]);
});

Deno.test(
  'Stacks.Launch rejects with stack_already_running when the other up won the conflict',
  async () => {
    const stack = launching({ answers: [conflict], containers: [container('web')] });
    const rejection = await rejectionOf(stack);

    assertEquals(rejection.errors, [
      { id: 'stack_already_running', workspace: 'feature', services: 'web' },
    ]);

    assertEquals(stack.commands, [['up', '-d', 'web']]);
  },
);

Deno.test('Stacks.Launch reports the first refusal when the retry is not a conflict', async () => {
  const stack = launching({
    answers: [conflict, { exitCode: 3, stderr: 'no space left' }],
  });

  const rejection = await rejectionOf(stack);

  assertEquals(rejection.errors, [{ id: 'compose_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 1 });
  assertEquals(rejection.details?.stderr, conflict.stderr);
});
