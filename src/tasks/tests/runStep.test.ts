import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { ComposeInvocation } from '@/docker/docker.ts';
import {
  composeProject,
  container,
  contextOf,
  fakeCompose,
  fakeInspection,
  modelOf,
  tracing,
} from '@/stacks/tests/fakes.ts';
import type { PlannedTask, RunNotes } from '@/tasks/runState.ts';
import { RunContainer } from '@/tasks/operations/runContainer.ts';
import { RunStep } from '@/tasks/operations/runStep.ts';
import { stepDocker } from '@/tasks/tests/stepFakes.ts';

const model = modelOf({ web: { image: 'web' } });

const invocation = {
  model,
  directory: '/work/shop',
  environment: {},
} as unknown as ComposeInvocation;

const tasks = {
  migrate: { service: 'web', mode: 'exec', argv: ['bin/migrate'], environment: { A: '1' } },
  suite: { service: 'web', argv: ['bin/suite'], cpus: 2 },
  seeded: { service: 'web', mode: 'exec', argv: ['bin/seed'], environmentFiles: ['missing.env'] },
};

const planned = (id: keyof typeof tasks, mode: 'exec' | 'run') =>
  ({ id, service: 'web', mode, argv: tasks[id].argv, interactive: false }) as PlannedTask;

function stepping({ failing = false, subscribed = true, temporaryFolder = '/tmp' } = {}) {
  const { compose, commands } = fakeCompose({
    model,
    answer: (argv) => (failing && argv[0] === 'run' ? { exitCode: 4 } : undefined),
  });

  const { docker, calls, watches } = stepDocker({ subscribed });
  const notes: RunNotes = {};

  const scope = {
    docker,
    cleanup: { deadlines: new Map<string, number>(), timeoutMs: 5000 },
    names: { next: 0 },
    notes,
    owner: '/owners/run-1',
    task: 'suite',
    temporaryFolder,
  };

  const steps = { compose, inspection: fakeInspection([container('web')]) };

  return { scope, steps, commands, calls, watches, notes };
}

Deno.test(
  'Tasks.RunStep runs an exec step in its running service with its environment',
  async () => {
    const { scope, steps, commands, calls, notes } = stepping();
    const { trace, events } = tracing();

    await runWithTrace(trace, () =>
      RunStep.execute({
        ...scope,
        steps,
        operationLabel: 'run-1',
        context: contextOf({ tasks }),
        invocation,
        step: planned('migrate', 'exec'),
        environment: { ACE_SHARD: '1' },
      }),
    );

    assertEquals(commands, [
      ['exec', '-T', '-e', 'A=1', '-e', 'ACE_SHARD=1', 'web', 'bin/migrate'],
    ]);

    assertEquals(calls, []);
    assertEquals(notes, {});

    assertEquals(events, [
      'Tasks.RunStep started',
      'Tasks.Exec started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Docker.ExecComposeService started',
      'Docker.ExecComposeService completed',
      'Tasks.Exec completed',
      'Tasks.RunStep completed',
    ]);
  },
);

Deno.test(
  'Tasks.RunStep rejects an environment file it cannot read before anything runs',
  async () => {
    const { scope, steps, commands } = stepping();
    const { trace, events } = tracing();

    const error = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          RunStep.execute({
            ...scope,
            steps,
            operationLabel: 'run-1',
            context: contextOf({ tasks }),
            invocation,
            step: planned('seeded', 'exec'),
          }),
        ),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'environment_file_missing' }]);
    assertEquals(commands, []);
    assertEquals(events, ['Tasks.RunStep started', 'Tasks.RunStep rejected']);
  },
);

Deno.test(
  'Tasks.RunStep rejects with task_limits_unwritable when the limits folder cannot be made',
  async () => {
    const { scope, steps, commands } = stepping({ temporaryFolder: '/nonexistent/ace-folder' });

    const error = await assertRejects(
      () =>
        runWithTrace(tracing().trace, () =>
          RunStep.execute({
            ...scope,
            steps,
            operationLabel: 'run-1',
            context: contextOf({ tasks }),
            invocation,
            step: planned('suite', 'run'),
          }),
        ),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'task_limits_unwritable' }]);
    assertEquals(commands, []);
  },
);

const name = `${composeProject}-web-run-1-1`;

function container1(scope: ReturnType<typeof stepping>['scope'], compose: unknown) {
  return {
    ...scope,
    compose: compose as never,
    operationLabel: 'run-1',
    composeProject,
    invocation,
    step: planned('suite', 'run'),
    environment: { B: '2' },
    timeoutMs: 60000,
  };
}

Deno.test(
  'Tasks.RunContainer runs the step in a container of its own and proves it gone',
  async () => {
    const { scope, steps, commands, calls, watches, notes } = stepping();
    const { trace, events } = tracing();

    await runWithTrace(trace, () => RunContainer.execute(container1(scope, steps.compose)));

    assertEquals(commands, [
      [
        'run',
        '--rm',
        '--no-deps',
        '-T',
        '-e',
        'B=2',
        '--label',
        'dev.ace.operation=run-1',
        '--label',
        'dev.ace.owner=/owners/run-1',
        '--label',
        'dev.ace.task=suite',
        '--name',
        name,
        'web',
        'bin/suite',
      ],
    ]);

    assertEquals(watches, [[composeProject, 'run-1', name]]);

    assertEquals(
      calls.map((argv) => argv[0]),
      ['ps', 'create', 'rm'],
    );

    assertEquals(notes, { removedContainers: [] });
    assertEquals(scope.names.next, 1);

    assertEquals(events, [
      'Tasks.RunContainer started',
      'Runs.RetrieveContainerLabels started',
      'Runs.RetrieveContainerLabels completed',
      'Docker.WatchContainerCreates started',
      'Docker.WatchContainerCreates completed',
      'Docker.RunComposeService started',
      'Docker.RunComposeService completed',
      'Tasks.RemoveOwnedContainers started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.ListContainerIdsByLabel completed',
      'Tasks.RemoveOwnedContainers completed',
      'Tasks.ClaimName started',
      'Docker.CreateContainer started',
      'Docker.CreateContainer completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Docker.RemoveContainers started',
      'Docker.RemoveContainers completed',
      'Tasks.ClaimName completed',
      'Tasks.RunContainer completed',
    ]);
  },
);

Deno.test(
  'Tasks.RunContainer rejects with task_failed when the step exits with an error',
  async () => {
    const { scope, steps, notes } = stepping({ failing: true });

    const error = await assertRejects(
      () =>
        runWithTrace(tracing().trace, () => RunContainer.execute(container1(scope, steps.compose))),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'task_failed' }]);
    assertEquals(error.details?.exitCode, 4);
    assertEquals(notes, { childExitCode: 4, removedContainers: [] });
  },
);

Deno.test(
  'Tasks.RunContainer rejects with cleanup_incomplete when the watch does not start',
  async () => {
    const { scope, steps, commands, notes } = stepping({ subscribed: false });
    const { trace, events } = tracing();

    const error = await assertRejects(
      () => runWithTrace(trace, () => RunContainer.execute(container1(scope, steps.compose))),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'cleanup_incomplete' }]);
    assertEquals(commands, []);
    assertEquals(notes, { cleanupComplete: false, cleanupPending: [name] });
    assertEquals(events, [
      'Tasks.RunContainer started',
      'Runs.RetrieveContainerLabels started',
      'Runs.RetrieveContainerLabels completed',
      'Docker.WatchContainerCreates started',
      'Docker.WatchContainerCreates completed',
      'Tasks.RunContainer rejected',
    ]);
  },
);
