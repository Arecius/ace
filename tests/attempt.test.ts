import { assertEquals, assertRejects } from '@std/assert';
import { attempt, failureOf } from '@/cli/attempt.ts';
import { fail, operation, reject, Rejection, rejectTool, succeed } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';

function tracing() {
  const lines: Record<string, unknown>[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: 'feature',
    report: {},
    emit: (entry) => {
      lines.push(entry);
    },
  };

  const logged = () =>
    lines.map(({ event, level, operation: name, context }) => ({ event, level, name, context }));

  return { trace, logged };
}

Deno.test('the bridge turns a rejection into a result and reports its fields', async () => {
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
});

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
      process: () => reject({ id: 'stack_task_running', task: 'test' }),
    });

    assertEquals(await attempt(trace, () => runWithTrace(trace, () => Down.execute(undefined))), {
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
