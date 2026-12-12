import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { ComposeInvocation } from '@/docker/docker.ts';
import {
  composeProject,
  contextOf,
  fakeCompose,
  fakeDocker,
  modelOf,
  tracing,
} from '@/stacks/tests/fakes.ts';
import type { RunNotes } from '@/tasks/runState.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';
import { StartPrerequisites } from '@/tasks/operations/startPrerequisites.ts';

const model = modelOf({ web: { image: 'web' }, db: { image: 'postgres' } });

// `test` builds the image of `web` and needs `db` running.
const planned = {
  tasks: [{ id: 'test', service: 'web', mode: 'run', argv: ['bin/test'], prerequisites: ['db'] }],
  shardSetup: null,
  shardTeardown: null,
  builds: ['web'],
  repositories: [],
  startupRoots: [],
} as unknown as TaskPlan;

function starting(failing: string | null = null) {
  const { compose, commands } = fakeCompose({
    model,
    answer: (argv) => (argv[0] === failing ? { exitCode: 3, stderr: 'no' } : undefined),
  });

  const { docker, calls } = fakeDocker();
  const notes: RunNotes = {};

  const input = {
    compose,
    docker,
    context: contextOf({}),
    invocation: { model, directory: '/work/shop', environment: {} } as unknown as ComposeInvocation,
    planned,
    waits: true,
    notes,
  };

  return { input, commands, calls, notes };
}

Deno.test(
  'Tasks.StartPrerequisites builds, then starts the prerequisites the probes cannot prove',
  async () => {
    const { input, commands, calls, notes } = starting();
    const { trace, events } = tracing();

    const built = await runWithTrace(trace, () => StartPrerequisites.execute(input));

    assertEquals(built, []);
    assertEquals(notes, {});

    assertEquals(commands, [
      ['build', 'web'],
      ['config', '--hash', 'db'],
      ['up', '-d', '--wait', 'db'],
    ]);

    assertEquals(calls, [
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${composeProject}`,
        '--filter',
        'label=com.docker.compose.oneoff=False',
      ],
      ['image', 'inspect', '--format', '{{json .Id}}', 'postgres'],
    ]);

    assertEquals(events, [
      'Tasks.StartPrerequisites started',
      'Docker.BuildComposeImages started',
      'Docker.BuildComposeImages completed',
      'Docker.FetchComposeServiceHashes started',
      'Docker.ListContainerIdsByLabel started',
      'Docker.FetchImageIds started',
      'Docker.ListContainerIdsByLabel completed',
      'Docker.FetchImageIds completed',
      'Docker.FetchComposeServiceHashes completed',
      'Docker.StartComposeServices started',
      'Docker.StartComposeServices completed',
      'Tasks.StartPrerequisites completed',
    ]);
  },
);

Deno.test('Tasks.StartPrerequisites rejects with compose_failed when Compose refuses', async () => {
  for (const failing of ['build', 'up']) {
    const { input, commands } = starting(failing);
    const { trace, events } = tracing();

    const error = await assertRejects(
      () => runWithTrace(trace, () => StartPrerequisites.execute(input)),
      Rejection,
    );

    assertEquals(error.errors, [{ id: 'compose_failed' }]);
    assertEquals(error.fields, { childExitCode: 3 });
    assertEquals(commands.length, failing === 'build' ? 1 : 3);

    // The probes run only once the builds are done.
    const probes =
      failing === 'build'
        ? []
        : [
            'Docker.FetchComposeServiceHashes started',
            'Docker.ListContainerIdsByLabel started',
            'Docker.FetchImageIds started',
            'Docker.ListContainerIdsByLabel completed',
            'Docker.FetchImageIds completed',
            'Docker.FetchComposeServiceHashes completed',
            'Docker.StartComposeServices started',
            'Docker.StartComposeServices completed',
          ];

    assertEquals(events, [
      'Tasks.StartPrerequisites started',
      'Docker.BuildComposeImages started',
      failing === 'build'
        ? 'Docker.BuildComposeImages rejected'
        : 'Docker.BuildComposeImages completed',
      ...probes,
      'Tasks.StartPrerequisites rejected',
    ]);
  }
});
