import { assertEquals, assertRejects } from '@std/assert';
import {
  attempt,
  fail,
  operation,
  reject,
  Rejection,
  rejectTool,
  rejectWith,
  succeed,
  unwrap,
} from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';

type Line = { event: string; level: string; operation: string; context: Record<string, unknown> };

function tracing() {
  const lines: Line[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: (entry) => {
      lines.push(entry as Line);
    },
  };

  const logged = () =>
    lines.map(({ event, level, operation: name, context }) => ({ event, level, name, context }));

  return { trace, logged, lines };
}

Deno.test(
  'an operation validates, processes what the validation loaded and logs both ends',
  async () => {
    const { trace, logged, lines } = tracing();
    const calls: string[] = [];

    const Double = operation({
      name: 'Numbers.Double',
      trace,
      context: ({ label }: { label: string; value: number }) => ({ label }),
      validate: ({ value }) => {
        calls.push('validate');

        return value < 0 ? reject('value_negative') : { factor: 2 };
      },
      process: ({ value }, { factor }) => {
        calls.push('process');

        return value * factor;
      },
    });

    assertEquals(await Double.execute({ label: 'a', value: 21 }), 42);
    assertEquals(calls, ['validate', 'process']);
    assertEquals(logged(), [
      { event: 'started', level: 'info', name: 'Numbers.Double', context: { label: 'a' } },
      { event: 'completed', level: 'info', name: 'Numbers.Double', context: { label: 'a' } },
    ]);

    assertEquals(
      {
        invocationId: (lines[0] as unknown as Trace).invocationId,
        projectId: (lines[0] as unknown as Trace).projectId,
        workspaceId: (lines[0] as unknown as Trace).workspaceId,
      },
      { invocationId: 'invocation-1', projectId: 'shop', workspaceId: 'feature' },
    );
  },
);

Deno.test('a rejection is logged with its identifiers and the process never runs', async () => {
  const { trace, logged } = tracing();
  let processed = false;

  const Double = operation({
    name: 'Numbers.Double',
    trace,
    context: ({ label }: { label: string; value: number }) => ({ label }),
    validate: ({ value }) => (value < 0 ? reject('value_negative', 'value_odd') : undefined),
    process: () => {
      processed = true;
    },
  });

  const rejection = await assertRejects(() => Double.execute({ label: 'b', value: -1 }), Rejection);

  assertEquals(rejection.errors, ['value_negative', 'value_odd']);
  assertEquals(processed, false);
  assertEquals(logged(), [
    { event: 'started', level: 'info', name: 'Numbers.Double', context: { label: 'b' } },
    {
      event: 'rejected',
      level: 'warn',
      name: 'Numbers.Double',
      context: { label: 'b', errors: ['value_negative', 'value_odd'] },
    },
  ]);
});

Deno.test('a defect is logged as failed and thrown again as it was', async () => {
  const { trace, logged } = tracing();

  const Broken = operation({
    name: 'Numbers.Broken',
    trace,
    process: () => {
      throw new TypeError('defect');
    },
  });

  await assertRejects(() => Broken.execute(undefined), TypeError, 'defect');
  assertEquals(logged(), [
    { event: 'started', level: 'info', name: 'Numbers.Broken', context: {} },
    {
      event: 'failed',
      level: 'error',
      name: 'Numbers.Broken',
      context: { errors: ['internal_error'] },
    },
  ]);
});

Deno.test("a child's rejection reaches the caller of its parent, logged by both", async () => {
  const { trace, logged } = tracing();

  const Child = operation({
    name: 'Numbers.Child',
    trace,
    process: () => rejectWith('balance_insufficient', { missing: 5 }),
  });

  const Parent = operation({
    name: 'Numbers.Parent',
    trace,
    process: () => Child.execute(undefined),
  });

  const rejection = await assertRejects(() => Parent.execute(undefined), Rejection);

  assertEquals(rejection.errors, ['balance_insufficient']);
  assertEquals(rejection.fields, { missing: 5 });
  assertEquals(
    logged().map(({ event, name }) => `${name} ${event}`),
    [
      'Numbers.Parent started',
      'Numbers.Child started',
      'Numbers.Child rejected',
      'Numbers.Parent rejected',
    ],
  );
});

Deno.test(
  'the bridges turn a rejection into a result and a failed result into a rejection',
  async () => {
    const { trace } = tracing();
    const output = { stderr: 'no such service', exitCode: 1 };

    assertEquals(await attempt(trace, () => Promise.resolve(7)), succeed(7));

    assertEquals(
      await attempt(trace, () =>
        Promise.resolve(rejectTool('docker', 'compose_failed', output, { childExitCode: 1 })),
      ),
      {
        success: false,
        errors: ['compose_failed'],
        details: { stderr: 'no such service', exitCode: 1, truncated: false, tool: 'docker' },
      },
    );

    assertEquals(trace.report, { childExitCode: 1 });
    assertEquals(
      await attempt(trace, () => Promise.resolve(reject('service_unknown'))),
      fail('service_unknown'),
    );

    await assertRejects(
      () => attempt(trace, () => Promise.reject(new TypeError('defect'))),
      TypeError,
      'defect',
    );

    assertEquals(unwrap(succeed('data')), 'data');

    const denied = await assertRejects(
      () =>
        Promise.resolve().then(() =>
          unwrap(
            {
              success: false,
              errors: ['permission_denied'],
              details: { stderr: 'denied', exitCode: 126, truncated: false },
            },
            { path: '/x' },
          ),
        ),
      Rejection,
    );

    assertEquals(denied.errors, ['permission_denied']);
    assertEquals(denied.details, { stderr: 'denied', exitCode: 126, truncated: false });
    assertEquals(denied.fields, { path: '/x' });
  },
);
