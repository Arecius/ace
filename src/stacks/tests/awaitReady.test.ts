import { assert, assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { createDocker, createDockerInspection, type Inspection } from '@/docker/lib/client.ts';
import { AwaitReady } from '@/stacks/operations/awaitReady.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';
import { composeProject, container, fakeInspection, modelOf, tracing } from './fakes.ts';

const model = modelOf({
  web: { depends_on: { migrate: { condition: 'service_completed_successfully' } } },
  migrate: {},
});

const input = {
  composeProject,
  model,
  runtime: ['migrate', 'web'],
  timeoutMs: 1000,
  pollIntervalMs: 5,
};

function readiness(
  state: (service: string) => Inspection['State'],
  signal = new AbortController().signal,
) {
  const commands: string[][] = [];
  const polls: string[] = [];

  const docker = createDocker({
    signal: new AbortController().signal,
    runner: {
      run({ argv }) {
        commands.push(argv);

        if (argv[0] === 'ps') {
          return Promise.resolve(outcome({ stdout: 'listed-web\nlisted-migrate\n' }));
        }

        const reference = argv.at(-1) ?? '';
        const service = reference.replace(/^(listed-|id-)/, '');
        const listed = reference.startsWith('listed-');

        if (!listed) {
          polls.push(reference);
        }

        return Promise.resolve(
          outcome({
            stdout: JSON.stringify([container(service, listed ? undefined : state(service))]),
          }),
        );
      },
    },
  });

  return { inspection: createDockerInspection({ docker, signal }), commands, polls };
}

Deno.test(
  'Stacks.AwaitReady waits for each service by its kind and gives its readiness',
  async () => {
    const { inspection, commands } = readiness((service) =>
      service === 'web'
        ? { Status: 'running', ExitCode: 0 }
        : {
            Status: 'exited',
            ExitCode: 0,
          },
    );

    const { trace, events } = tracing();

    assertEquals(await runWithTrace(trace, () => AwaitReady.execute({ ...input, inspection })), [
      { service: 'migrate', containerId: 'id-migrate', state: 'exited' },
      { service: 'web', containerId: 'id-web', state: 'unverified' },
    ]);

    assertEquals(
      commands.slice(1).map(([resource, verb, format, , id]) => [resource, verb, format, id]),
      [
        ['container', 'inspect', '--format', 'listed-web'],
        ['container', 'inspect', '--format', 'listed-migrate'],
        ['container', 'inspect', '--format', 'id-migrate'],
        ['container', 'inspect', '--format', 'id-web'],
      ],
    );

    assertEquals(commands[0], [
      'ps',
      '--all',
      '--quiet',
      '--filter',
      `label=com.docker.compose.project=${composeProject}`,
    ]);

    assertEquals(events, [
      'Stacks.AwaitReady started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Docker.InspectContainer started',
      'Docker.InspectContainer completed',
      'Stacks.AwaitReady completed',
    ]);
  },
);

Deno.test('Stacks.AwaitReady reports a healthy container as ready', async () => {
  const { inspection } = readiness(() => ({
    Status: 'running',
    ExitCode: 0,
    Health: { Status: 'healthy' },
  }));

  assertEquals(await AwaitReady.execute({ ...input, inspection, runtime: ['web'] }), [
    { service: 'web', containerId: 'id-web', state: 'ready' },
  ]);
});

for (const { service, state, id } of [
  {
    service: 'web',
    state: { Status: 'running', ExitCode: 0, Health: { Status: 'unhealthy' } },
    id: 'readiness_unhealthy',
  },
  { service: 'migrate', state: { Status: 'exited', ExitCode: 7 }, id: 'task_failed' },
]) {
  Deno.test(`Stacks.AwaitReady rejects with ${id}`, async () => {
    const { inspection } = readiness(() => state);

    const rejection = await assertRejects(
      () => AwaitReady.execute({ ...input, inspection, runtime: [service] }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id }]);
    assertEquals(rejection.fields, {});
  });
}

Deno.test('Stacks.AwaitReady keeps polling until the readiness timeout', async () => {
  const { inspection, polls } = readiness(() => ({ Status: 'created', ExitCode: 0 }));

  const rejection = await assertRejects(
    () => AwaitReady.execute({ ...input, inspection, runtime: ['web'], timeoutMs: 60 }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'readiness_timeout' }]);
  assertEquals(rejection.fields, {});
  assert(polls.length > 1, `expected multiple polls, got ${polls.length}`);
});

Deno.test('Stacks.AwaitReady checks an aborted signal before the first poll', async () => {
  const { inspection, polls } = readiness(
    () => ({ Status: 'created', ExitCode: 0 }),
    AbortSignal.abort(),
  );

  const rejection = await assertRejects(
    () => AwaitReady.execute({ ...input, inspection, runtime: ['web'] }),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
  assertEquals(polls, []);
});

Deno.test('Stacks.AwaitReady gives nothing for no services', async () => {
  const inspection = fakeInspection([container('web')]);

  assertEquals(await AwaitReady.execute({ ...input, inspection, runtime: [] }), []);
});

Deno.test('Stacks.AwaitReady rejects when a service has no container', async () => {
  const inspection = fakeInspection([container('web')]);
  const { trace, events } = tracing();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => AwaitReady.execute({ ...input, inspection })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'container_missing' }]);
  assertEquals(events, [
    'Stacks.AwaitReady started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Stacks.AwaitReady rejected',
  ]);
});
