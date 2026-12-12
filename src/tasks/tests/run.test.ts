import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import {
  container,
  contextOf,
  fakeCompose,
  fakeDocker,
  fakeInspection,
  modelOf,
  tracing,
} from '@/stacks/tests/fakes.ts';
import { newRunCounters } from '@/tasks/lib/runState.ts';
import { addNotes, Run } from '@/tasks/operations/run.ts';

// Every task here runs inside the running `web` service, so no step container is created.
const tasks = {
  migrate: { service: 'web', mode: 'exec', argv: ['bin/migrate'] },
  test: {
    service: 'web',
    mode: 'exec',
    argv: ['bin/test'],
    forwardArgs: 'append',
    dependsOn: ['migrate'],
  },
  console: { service: 'web', mode: 'exec', interactive: true, argv: ['bin/console'] },
  suite: { service: 'web', argv: ['bin/suite'], dependsOn: ['migrate'], parallel: { shards: 2 } },
};

function running({
  refusal = null as string | null,
  failing = null as string | null,
  exitCode = 2,
  // Docker refuses to list the containers of the project.
  unlisted = false,
} = {}) {
  const { compose, commands } = fakeCompose({
    model: modelOf({ web: { image: 'web' } }),
    refusal,
    answer: (argv) => (failing && argv.includes(failing) ? { exitCode } : undefined),
  });

  const { docker, calls } = fakeDocker({
    answer: (argv) => (unlisted && argv[0] === 'ps' ? { exitCode: 1 } : undefined),
  });

  const { trace, events } = tracing();

  const deps = {
    compose,
    inspection: fakeInspection([container('web')]),
    cleanupDocker: docker,
    runs: newRunCounters(),
  };

  return { deps, context: contextOf({ tasks }), commands, calls, events, trace };
}

Deno.test('Tasks.Run runs the tasks a task depends on, then the task', async () => {
  const { context, commands, events, trace, deps } = running();

  const ran = await runWithTrace(trace, () =>
    Run.execute({ ...deps, ...{ context, task: 'test', forwarded: ['spec/a'] } }),
  );

  assertEquals(ran, {
    task: 'test',
    completed: ['migrate', 'test'],
    notes: {
      task: 'test',
      order: ['migrate', 'test'],
      completed: ['migrate', 'test'],
      halted: [],
      cleanupComplete: true,
    },
  });

  assertEquals(Object.keys(ran.notes), ['task', 'order', 'completed', 'halted', 'cleanupComplete']);

  assertEquals(commands, [
    ['exec', '-T', 'web', 'bin/migrate'],
    ['exec', '-T', 'web', 'bin/test', 'spec/a'],
  ]);

  assertEquals(events, [
    'Tasks.Run started',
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
    'Runs.HoldAdmission started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Runs.Open started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Runs.Open completed',
    'Runs.HoldAdmission completed',
    'Runs.RemoveStandins started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.RemoveStandins completed',
    'Runs.Recover started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.Recover completed',
    'Tasks.StartPrerequisites started',
    'Tasks.StartPrerequisites completed',
    'Tasks.RunStep started',
    'Tasks.Exec started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Docker.ExecComposeService started',
    'Docker.ExecComposeService completed',
    'Tasks.Exec completed',
    'Tasks.RunStep completed',
    'Tasks.RunStep started',
    'Tasks.Exec started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Docker.ExecComposeService started',
    'Docker.ExecComposeService completed',
    'Tasks.Exec completed',
    'Tasks.RunStep completed',
    'Tasks.Run completed',
  ]);

  // The caller puts the notes in the report.
  assertEquals(trace.report, {});
});

Deno.test('Tasks.Run rejects what its input does not allow before anything runs', async () => {
  const refusals = [
    { input: { task: 'ghost', forwarded: [] }, error: 'task_unknown' },
    { input: { task: 'test', forwarded: [], shards: 2 }, error: 'task_shards_invalid' },
    { input: { task: 'migrate', forwarded: ['x'] }, error: 'task_arguments_not_allowed' },
    {
      input: { task: 'console', forwarded: [], json: true },
      error: 'interactive_json_not_allowed',
    },
  ];

  for (const { input, error } of refusals) {
    const { context, commands, calls, events, trace, deps } = running();

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => Run.execute({ ...deps, ...{ context, ...input } })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: error }]);
    assertEquals(commands, []);
    assertEquals(calls, []);
    assertEquals(events, ['Tasks.Run started', 'Tasks.Run rejected']);
    assertEquals(trace.report, {});
  }

  const unprepared = running({ refusal: 'compose_output_invalid' });

  const invalid = await assertRejects(
    () =>
      runWithTrace(unprepared.trace, () =>
        Run.execute({
          ...unprepared.deps,
          ...{ context: unprepared.context, task: 'test', forwarded: [] },
        }),
      ),
    Rejection,
  );

  assertEquals(invalid.errors, [{ id: 'compose_output_invalid' }]);
  assertEquals(unprepared.calls, []);
  assertEquals(unprepared.trace.report, {});
});

Deno.test('Tasks.Run stops at the first task that fails and says what did not run', async () => {
  const { context, commands, events, trace, deps } = running({ failing: 'bin/migrate' });

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Run.execute({ ...deps, ...{ context, task: 'test', forwarded: [] } }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'task_failed' }]);

  // The run's notes come first, then the step's own field.
  assertEquals(rejection.fields, {
    task: 'test',
    order: ['migrate', 'test'],
    completed: [],
    halted: ['test'],
    cleanupComplete: true,
    childExitCode: 2,
  });

  assertEquals(Object.keys(rejection.fields), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'childExitCode',
  ]);

  assertEquals(rejection.details, { stderr: '', exitCode: 2, truncated: false });
  assertEquals(commands, [['exec', '-T', 'web', 'bin/migrate']]);

  assertEquals(events, [
    'Tasks.Run started',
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
    'Runs.HoldAdmission started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Runs.Open started',
    'Slots.FetchFolder started',
    'Slots.FetchFolder completed',
    'Runs.Open completed',
    'Runs.HoldAdmission completed',
    'Runs.RemoveStandins started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.RemoveStandins completed',
    'Runs.Recover started',
    'Docker.ListContainerIdsByLabel started',
    'Docker.ListContainerIdsByLabel completed',
    'Runs.Recover completed',
    'Tasks.StartPrerequisites started',
    'Tasks.StartPrerequisites completed',
    'Tasks.RunStep started',
    'Tasks.Exec started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Docker.ExecComposeService started',
    'Docker.ExecComposeService completed',
    'Tasks.Exec rejected',
    'Tasks.RunStep rejected',
    'Tasks.Run rejected',
  ]);

  assertEquals(trace.report, {});
});

Deno.test('Tasks.Run fails as a shard run when a dependency of a sharded task fails', async () => {
  const { context, commands, deps, trace } = running({ failing: 'bin/migrate', exitCode: 7 });

  const rejection = await assertRejects(
    () =>
      runWithTrace(trace, () =>
        Run.execute({ ...deps, ...{ context, task: 'suite', forwarded: [] } }),
      ),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'task_shard_failed' }, { id: 'task_failed' }]);

  assertEquals(rejection.fields, {
    task: 'suite',
    order: ['migrate', 'suite'],
    completed: [],
    halted: ['suite'],
    cleanupComplete: true,
    childExitCode: 7,
    shards: {
      task: 'suite',
      count: 2,
      choice: { by: 'fixed' },
      cpus: 1,
      memoryBytes: null,
      durationMs: 0,
      results: [],
      notStarted: { reason: 'dependency_failed', task: 'migrate' },
    },
  });

  assertEquals(Object.keys(rejection.fields), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'childExitCode',
    'shards',
  ]);

  assertEquals(rejection.details, { stderr: '', exitCode: 7, truncated: false });
  assertEquals(commands, [['exec', '-T', 'web', 'bin/migrate']]);
});

Deno.test(
  'Tasks.Run reports a cleanup it could not finish before it closes, and runs nothing',
  async () => {
    const { context, commands, trace, deps } = running({ unlisted: true });

    const rejection = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Run.execute({ ...deps, ...{ context, task: 'test', forwarded: [] } }),
        ),
      Rejection,
    );

    const pending = ['com.docker.compose.project=ace-shop-feature-abcd1234,dev.ace.standin=true'];

    assertEquals(rejection.errors, [{ id: 'cleanup_incomplete' }]);

    assertEquals(rejection.fields, {
      task: 'test',
      order: ['migrate', 'test'],
      completed: [],
      halted: ['migrate', 'test'],
      cleanupComplete: false,
      cleanupPending: pending,
    });

    assertEquals(Object.keys(rejection.fields), [
      'task',
      'order',
      'completed',
      'halted',
      'cleanupComplete',
      'cleanupPending',
    ]);

    assertEquals(commands, []);
    assertEquals(trace.report, {});
  },
);

Deno.test(
  'addNotes drops the slot waits and shards an earlier task left when this one has none',
  () => {
    const report: Record<string, unknown> = {};

    addNotes(report, {
      task: 'first',
      slotWaits: [{ task: 'first', waitedMs: 40 }],
      shards: { count: 2 },
      removedContainers: ['a'],
    });

    addNotes(report, { task: 'second', removedContainers: ['b'] });

    assertEquals(report, { task: 'second', removedContainers: ['a', 'b'] });

    addNotes(report, { task: 'third', slotWaits: [{ task: 'third', waitedMs: 5 }] });

    assertEquals(report, {
      task: 'third',
      slotWaits: [{ task: 'third', waitedMs: 5 }],
      removedContainers: ['a', 'b'],
    });
  },
);
