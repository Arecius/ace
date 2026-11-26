import { assertEquals, assertRejects } from '@std/assert';
import {
  attempt,
  fail,
  failureOf,
  operation,
  reject,
  Rejection,
  rejectTool,
  rejectWith,
  succeed,
  unwrap,
} from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';

type Line = {
  invocationId?: string;
  timestamp?: string;
  event: string;
  level: string;
  operation: string;
  context: Record<string, unknown>;
};

function tracing(invocationId = 'invocation-1') {
  const lines: Line[] = [];

  const trace: Trace = {
    invocationId,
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

  assertEquals(rejection.errors, [{ id: 'value_negative' }, { id: 'value_odd' }]);
  assertEquals(processed, false);
  assertEquals(logged(), [
    { event: 'started', level: 'info', name: 'Numbers.Double', context: { label: 'b' } },
    {
      event: 'rejected',
      level: 'warn',
      name: 'Numbers.Double',
      context: { label: 'b', errors: [{ id: 'value_negative' }, { id: 'value_odd' }] },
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
      context: { errors: [{ id: 'internal_error' }] },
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

  assertEquals(rejection.errors, [{ id: 'balance_insufficient' }]);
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
        errors: [{ id: 'compose_failed' }],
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
              errors: [{ id: 'permission_denied' }],
              details: { stderr: 'denied', exitCode: 126, truncated: false },
            },
            { path: '/x' },
          ),
        ),
      Rejection,
    );

    assertEquals(denied.errors, [{ id: 'permission_denied' }]);
    assertEquals(denied.details, { stderr: 'denied', exitCode: 126, truncated: false });
    assertEquals(denied.fields, { path: '/x' });
  },
);

Deno.test(
  'a bridge with no trace keeps the rejection fields in the result and the re-raise',
  async () => {
    const failed = await attempt(null, () =>
      Promise.resolve(rejectWith({ id: 'deploy_dirty', folder: '/x' }, { files: ['a'] })),
    );

    assertEquals(failed, {
      success: false,
      errors: [{ id: 'deploy_dirty', folder: '/x' }],
      fields: { files: ['a'] },
    });

    const raised = await assertRejects(
      () => Promise.resolve().then(() => unwrap(failed)),
      Rejection,
    );

    assertEquals(raised.fields, { files: ['a'] });
  },
);

Deno.test(
  'reject takes an identifier alone or with its parameters, and stores objects',
  async () => {
    const plain = await assertRejects(
      () => Promise.resolve().then(() => reject('service_unknown', 'ports_required')),
      Rejection,
    );

    assertEquals(plain.errors, [{ id: 'service_unknown' }, { id: 'ports_required' }]);
    assertEquals(plain.message, 'service_unknown, ports_required');

    const mixed = await assertRejects(
      () =>
        Promise.resolve().then(() =>
          reject('cleanup_incomplete', { id: 'stack_task_running', task: 'test' }),
        ),
      Rejection,
    );

    assertEquals(mixed.errors, [
      { id: 'cleanup_incomplete' },
      { id: 'stack_task_running', task: 'test' },
    ]);

    assertEquals(mixed.message, 'cleanup_incomplete, stack_task_running');

    const withFields = await assertRejects(
      () =>
        Promise.resolve().then(() =>
          rejectWith({ id: 'definition_missing', file: 'compose.yaml' }, { path: '/x' }),
        ),
      Rejection,
    );

    assertEquals(withFields.errors, [{ id: 'definition_missing', file: 'compose.yaml' }]);
    assertEquals(withFields.fields, { path: '/x' });

    const output = { stderr: 'no such volume', exitCode: 1 };

    const tool = await assertRejects(
      () =>
        Promise.resolve().then(() =>
          rejectTool('docker', { id: 'volume_copy_failed', volume: 'data' }, output),
        ),
      Rejection,
    );

    assertEquals(tool.errors, [{ id: 'volume_copy_failed', volume: 'data' }]);

    assertEquals(tool.details, {
      stderr: 'no such volume',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    });

    const denied = await assertRejects(
      () =>
        Promise.resolve().then(() =>
          rejectTool(
            'docker',
            { id: 'volume_copy_failed', volume: 'data' },
            { stderr: 'permission denied', exitCode: 1 },
          ),
        ),
      Rejection,
    );

    assertEquals(denied.errors, [{ id: 'permission_denied' }]);
  },
);

Deno.test(
  'failureOf gives the result a caller of results reads, and the log the same errors',
  async () => {
    const rejection = new Rejection(
      [
        'cleanup_incomplete',
        { id: 'stack_already_running', workspace: 'feature', services: 'migrate,web' },
      ],
      { details: { stderr: 'busy', exitCode: 1, truncated: false } },
    );

    assertEquals(failureOf(rejection), {
      success: false,
      errors: [
        { id: 'cleanup_incomplete' },
        { id: 'stack_already_running', workspace: 'feature', services: 'migrate,web' },
      ],
      details: { stderr: 'busy', exitCode: 1, truncated: false },
    });

    assertEquals(failureOf(new Rejection(['service_unknown'])), {
      success: false,
      errors: [{ id: 'service_unknown' }],
    });

    const { trace, logged } = tracing();

    const Down = operation({
      name: 'Stacks.Down',
      trace,
      process: () => reject({ id: 'stack_task_running', task: 'test' }),
    });

    assertEquals(await attempt(trace, () => Down.execute(undefined)), {
      success: false,
      errors: [{ id: 'stack_task_running', task: 'test' }],
    });

    assertEquals(logged().at(-1), {
      event: 'rejected',
      level: 'warn',
      name: 'Stacks.Down',
      context: { errors: [{ id: 'stack_task_running', task: 'test' }] },
    });
  },
);

Deno.test('unwrap of a result gives a rejection with the same errors', () => {
  const result = fail({ id: 'definition_missing', file: 'compose.yaml' }, 'service_unknown');

  let rejection: Rejection | undefined;

  try {
    unwrap(result);
  } catch (error) {
    rejection = error as Rejection;
  }

  assertEquals(rejection?.errors, [
    { id: 'definition_missing', file: 'compose.yaml' },
    { id: 'service_unknown' },
  ]);

  assertEquals(failureOf(rejection as Rejection), result);
});

Deno.test(
  'an operation without a trace argument logs to the ambient trace, as one given it',
  async () => {
    const byHand = tracing();
    const ambient = tracing();

    const definition = {
      name: 'Numbers.Double',
      context: ({ label }: { label: string; value: number }) => ({ label }),
      validate: ({ value }: { label: string; value: number }) =>
        value < 0 ? reject('value_negative') : undefined,
      process: ({ value }: { label: string; value: number }) => value * 2,
    };

    const Given = operation({ ...definition, trace: byHand.trace });
    const Ambient = operation(definition);

    await Given.execute({ label: 'a', value: 1 });
    await assertRejects(() => Given.execute({ label: 'b', value: -1 }), Rejection);
    await runWithTrace(ambient.trace, async () => {
      await Ambient.execute({ label: 'a', value: 1 });
      await assertRejects(() => Ambient.execute({ label: 'b', value: -1 }), Rejection);
    });

    assertEquals(ambient.lines.length, 4);
    assertEquals(ambient.lines.map(withoutTime), byHand.lines.map(withoutTime));
  },
);

Deno.test('with no ambient trace an operation runs silently', async () => {
  const Double = operation({ name: 'Numbers.Double', process: (value: number) => value * 2 });

  assertEquals(await Double.execute(4), 8);
});

Deno.test('nested operations share the ambient trace', async () => {
  const { trace, logged } = tracing();
  const Child = operation({ name: 'Numbers.Child', process: () => 1 });
  const Parent = operation({ name: 'Numbers.Parent', process: () => Child.execute(undefined) });

  await runWithTrace(trace, () => Parent.execute(undefined));

  assertEquals(
    logged().map(({ event, name }) => `${name} ${event}`),
    [
      'Numbers.Parent started',
      'Numbers.Child started',
      'Numbers.Child completed',
      'Numbers.Parent completed',
    ],
  );
});

Deno.test("two concurrent chains do not see each other's trace", async () => {
  const first = tracing('first');
  const second = tracing('second');
  const gate = Promise.withResolvers<void>();

  const Child = operation({
    name: 'Numbers.Child',
    process: async () => {
      await gate.promise;
    },
  });

  const Parent = operation({ name: 'Numbers.Parent', process: () => Child.execute(undefined) });

  const runs = [
    runWithTrace(first.trace, () => Parent.execute(undefined)),
    runWithTrace(second.trace, () => Parent.execute(undefined)),
  ];

  await Promise.resolve();
  gate.resolve();
  await Promise.all(runs);

  const names = (lines: Line[]) => lines.map(({ operation: name, event }) => `${name} ${event}`);

  const expected = [
    'Numbers.Parent started',
    'Numbers.Child started',
    'Numbers.Child completed',
    'Numbers.Parent completed',
  ];

  assertEquals(names(first.lines), expected);
  assertEquals(names(second.lines), expected);
  assertEquals(new Set(first.lines.map(({ invocationId }) => invocationId)), new Set(['first']));
  assertEquals(new Set(second.lines.map(({ invocationId }) => invocationId)), new Set(['second']));
});

function withoutTime(line: Line) {
  return { ...line, timestamp: undefined };
}
