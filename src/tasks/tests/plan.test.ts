import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { contextOf, fakeCompose, modelOf, tracing } from '@/stacks/tests/fakes.ts';
import { Plan } from '@/tasks/operations/plan.ts';

const model = modelOf({
  web: { build: '.', depends_on: ['db'] },
  db: { image: 'postgres' },
});

const tasks = {
  migrate: { service: 'web', argv: ['bin/migrate'], requires: ['db'] },
  test: {
    service: 'web',
    argv: ['bin/test'],
    targetedArgv: ['bin/test', '--only'],
    forwardArgs: 'append',
    dependsOn: ['migrate'],
    requires: ['db'],
  },
  console: { service: 'web', mode: 'exec', interactive: true, argv: ['bin/console'] },
};

function planning(manifestTasks: Record<string, unknown> = tasks, refusal: string | null = null) {
  const { compose } = fakeCompose({ model, refusal });
  const { trace, events } = tracing();

  return {
    deps: { compose },
    trace,
    context: contextOf({ tasks: manifestTasks }),
    events,
  };
}

async function refusalOf(manifestTasks: Record<string, unknown>, task: string, forwarded = ['x']) {
  const { context, deps, trace } = planning(manifestTasks);

  return (
    await assertRejects(
      () => runWithTrace(trace, () => Plan.execute({ ...deps, ...{ context, task, forwarded } })),
      Rejection,
    )
  ).errors;
}

Deno.test('Tasks.Plan gives the tasks in order, what to build and what to start', async () => {
  const { context, events, deps, trace } = planning();

  assertEquals(
    await runWithTrace(trace, () =>
      Plan.execute({ ...deps, ...{ context, task: 'test', forwarded: ['spec/a'] } }),
    ),
    {
      tasks: [
        {
          id: 'migrate',
          service: 'web',
          mode: 'run',
          interactive: false,
          argv: ['bin/migrate'],
          prerequisites: ['db'],
          parallel: null,
        },
        {
          id: 'test',
          service: 'web',
          mode: 'run',
          interactive: false,
          argv: ['bin/test', '--only', 'spec/a'],
          prerequisites: ['db'],
          parallel: null,
        },
      ],
      shardSetup: null,
      shardTeardown: null,
      builds: ['web'],
      repositories: [],
      startupRoots: ['web'],
    },
  );

  assertEquals(events, [
    'Tasks.Plan started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Stacks.PlanServices started',
    'Stacks.PlanServices completed',
    'Stacks.PlanServices started',
    'Stacks.PlanServices completed',
    'Stacks.PlanServices started',
    'Stacks.PlanServices completed',
    'Stacks.PlanServices started',
    'Stacks.PlanServices completed',
    'Tasks.Plan completed',
  ]);

  const console = await runWithTrace(trace, () =>
    Plan.execute({ ...deps, ...{ context, task: 'console', forwarded: [] } }),
  );

  assertEquals(console.tasks, [
    {
      id: 'console',
      service: 'web',
      mode: 'exec',
      interactive: true,
      argv: ['bin/console'],
      prerequisites: [],
      parallel: null,
    },
  ]);
});

Deno.test('Tasks.Plan rejects a task it does not know and arguments it does not take', async () => {
  const { context, events, deps, trace } = planning();

  const unknown = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Plan.execute({ ...deps, ...{ context, task: 'ghost', forwarded: [] } }),
      ),
    Rejection,
  );

  assertEquals(unknown.errors, [{ id: 'task_unknown' }]);
  assertEquals(events, [
    'Tasks.Plan started',
    'Stacks.Prepare started',
    'Docker.FetchComposeModel started',
    'Docker.FetchComposeModel completed',
    'Stacks.Prepare completed',
    'Tasks.Plan rejected',
  ]);

  assertEquals(await refusalOf(tasks, 'migrate'), [{ id: 'task_arguments_not_allowed' }]);

  const shardStepMissing = {
    test: { service: 'web', argv: ['bin/test'], parallel: { shardSetup: 'ghost' } },
  };

  assertEquals(await refusalOf(shardStepMissing, 'test', []), [{ id: 'task_unknown' }]);
});

Deno.test('Tasks.Plan rejects dependencies that do not form an order', async () => {
  const cycle = {
    a: { service: 'web', argv: ['a'], dependsOn: ['b'] },
    b: { service: 'web', argv: ['b'], dependsOn: ['a'] },
  };

  assertEquals(await refusalOf(cycle, 'a', []), [{ id: 'dependency_cycle' }]);

  const dangling = { a: { service: 'web', argv: ['a'], dependsOn: ['ghost'] } };

  assertEquals(await refusalOf(dangling, 'a', []), [{ id: 'reference_unknown' }]);
});

Deno.test('Tasks.Plan passes on the refusal of the Compose model', async () => {
  const { context, deps, trace } = planning(tasks, 'compose_output_invalid');

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Plan.execute({ ...deps, ...{ context, task: 'test', forwarded: [] } }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'compose_output_invalid' }]);
});
