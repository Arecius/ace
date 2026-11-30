import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { tracing, contextOf, fakeCompose } from '@/stacks/tests/fakes.ts';
import { dependencies } from '@/workspaces/tests/childOperationFakes.ts';
import { RunStartupTasks } from '@/workspaces/operations/runStartupTasks.ts';

Deno.test('RunStartupTasks runs each task and passes a task refusal with its name', async () => {
  const deps = dependencies();

  const context = contextOf({
    tasks: { migrate: { service: 'web', mode: 'exec', argv: ['migrate'] } },
    startup: { tasks: ['migrate'] },
  });

  const input = {
    ...deps,
    compose: fakeCompose().compose,
    context,
    completed: [],
    directory: '/work/shop',
    branches: {},
    services: [],
    build: false,
    confirmSeedCopy: false,
  };

  await runWithTrace(tracing().trace, () => RunStartupTasks.execute(input));
  assertEquals(input.completed, ['migrate']);

  const failed = {
    ...input,
    completed: [],
    compose: fakeCompose({ answer: () => ({ exitCode: 2, stderr: 'failed' }) }).compose,
  };

  const error = await assertRejects(
    () => runWithTrace(tracing().trace, () => RunStartupTasks.execute(failed)),
    Rejection,
  );

  assertEquals(error.fields.startupFailed, 'migrate');
  assertEquals(error.errors, [{ id: 'task_failed' }]);
  assertEquals(failed.completed, []);
});
