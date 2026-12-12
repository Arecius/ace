import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import { createCompose } from '@/docker/docker.ts';
import {
  container,
  contextOf,
  fakeCompose,
  fakeInspection,
  tracing,
} from '@/stacks/tests/fakes.ts';
import { Exec } from '@/tasks/operations/exec.ts';
import { outcome } from '../../../tests/helpers/fakeDocker.ts';

const input = {
  invocation: { directory: '/work/shop', environment: {} },
  composeProject: 'ace-shop-feature-abcd1234',
  service: 'web',
  argv: ['ls', '-la'],
  environment: { RAILS_ENV: 'test' },
  timeoutMs: 1000,
};

function executing({ exitCode = 0, containers = [container('web')] } = {}) {
  const { compose, commands } = fakeCompose({ answer: () => ({ exitCode }) });
  const { trace, events } = tracing();

  return { deps: { compose, inspection: fakeInspection(containers) }, commands, events, trace };
}

Deno.test('Tasks.Exec runs the command in the running service, with its environment', async () => {
  const plain = executing();

  assertEquals(
    await runWithTrace(plain.trace, () => Exec.execute({ ...plain.deps, ...input })),
    undefined,
  );

  assertEquals(plain.commands, [['exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);
  assertEquals(plain.events, [
    'Tasks.Exec started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Docker.ExecComposeService started',
    'Docker.ExecComposeService completed',
    'Tasks.Exec completed',
  ]);

  assertEquals(plain.trace.report, {});

  const interactive = executing();

  await runWithTrace(interactive.trace, () =>
    Exec.execute({ ...interactive.deps, ...{ ...input, interactive: true } }),
  );

  assertEquals(interactive.commands, [['exec', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);
});

Deno.test(
  'Tasks.Exec rejects a service with no running container before Compose runs',
  async () => {
    const stopped = executing({
      containers: [container('web', { Status: 'exited', ExitCode: 0 })],
    });

    const exited = await assertRejects(
      () => runWithTrace(stopped.trace, () => Exec.execute({ ...stopped.deps, ...input })),
      Rejection,
    );

    assertEquals(exited.errors, [{ id: 'target_not_running' }]);
    assertEquals(stopped.commands, []);
    assertEquals(stopped.events, [
      'Tasks.Exec started',
      'Docker.ListContainersByLabel started',
      'Docker.ListContainersByLabel completed',
      'Tasks.Exec rejected',
    ]);

    const other = executing({ containers: [container('db')] });

    const absent = await assertRejects(
      () => runWithTrace(other.trace, () => Exec.execute({ ...other.deps, ...input })),
      Rejection,
    );

    assertEquals(absent.errors, [{ id: 'target_not_running' }]);
    assertEquals(other.commands, []);
  },
);

Deno.test('Tasks.Exec rejects a command that exits with an error, with its exit code', async () => {
  const { events, deps, trace } = executing({ exitCode: 3 });

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Exec.execute({ ...deps, ...input })),
    Rejection,
  );

  assertEquals(rejection.errors, [{ id: 'task_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 3 });
  assertEquals(rejection.details, { stderr: '', exitCode: 3, truncated: false });
  assertEquals(events, [
    'Tasks.Exec started',
    'Docker.ListContainersByLabel started',
    'Docker.ListContainersByLabel completed',
    'Docker.ExecComposeService started',
    'Docker.ExecComposeService completed',
    'Tasks.Exec rejected',
  ]);
});

Deno.test(
  'Tasks.Exec says what an ended exec leaves running, and passes on a refusal',
  async () => {
    const refusing = (error: string) =>
      Exec.execute({
        compose: createCompose({
          signal: new AbortController().signal,
          runner: {
            run({ argv }) {
              assertEquals(argv, [
                'compose',
                'exec',
                '-T',
                '-e',
                'RAILS_ENV=test',
                'web',
                'ls',
                '-la',
              ]);

              if (error === 'docker_unavailable') {
                return Promise.reject(new Rejection([error]));
              }

              return Promise.resolve(
                outcome({
                  cancelled: error === 'operation_cancelled',
                  timedOut: error === 'operation_timeout',
                  exitCode: null,
                }),
              );
            },
          },
        }),
        inspection: fakeInspection([container('web')]),
        ...input,
      });

    for (const error of ['operation_timeout', 'operation_cancelled']) {
      const ended = await assertRejects(() => refusing(error), Rejection);

      assertEquals(ended.errors, [{ id: error }]);
      assertEquals(ended.fields, { limitations: ['exec_descendants_not_terminated'] });
    }

    const unavailable = await assertRejects(() => refusing('docker_unavailable'), Rejection);

    assertEquals(unavailable.errors, [{ id: 'docker_unavailable' }]);
    assertEquals(unavailable.fields, {});

    const { compose, commands } = fakeCompose();

    const unlisted = await assertRejects(
      () =>
        Exec.execute({
          compose,
          inspection: {
            listByLabel: () => Promise.reject(new Rejection(['docker_inspect_failed'])),
          } as unknown as DockerInspection,
          ...input,
        }),
      Rejection,
    );

    assertEquals(unlisted.errors, [{ id: 'docker_inspect_failed' }]);
    assertEquals(commands, []);
  },
);

Deno.test(
  'Tasks.Exec given a workspace prepares it and rejects a service it does not declare',
  async () => {
    const command = {
      service: 'web',
      argv: ['ls', '-la'],
      environment: { RAILS_ENV: 'test' },
      timeoutMs: 1000,
    };

    const context = contextOf();
    const known = executing();

    assertEquals(
      await runWithTrace(known.trace, () =>
        Exec.execute({ ...known.deps, ...{ ...command, context } }),
      ),
      undefined,
    );

    assertEquals(known.commands, [['exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);

    const ghost = executing({ containers: [container('ghost')] });

    const unknown = await assertRejects(
      () =>
        runWithTrace(ghost.trace, () =>
          Exec.execute({ ...ghost.deps, ...{ ...command, context, service: 'ghost' } }),
        ),
      Rejection,
    );

    assertEquals(unknown.errors, [{ id: 'service_unknown' }]);
    assertEquals(unknown.fields, {});
    assertEquals(ghost.commands, []);
    assertEquals(ghost.events, [
      'Tasks.Exec started',
      'Stacks.Prepare started',
      'Docker.FetchComposeModel started',
      'Docker.FetchComposeModel completed',
      'Stacks.Prepare completed',
      'Tasks.Exec rejected',
    ]);

    // What Compose refuses of the workspace comes before the service is looked at.
    const { trace } = tracing();

    const unprepared = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Exec.execute({
            compose: fakeCompose({ refusal: 'compose_must_not_run' }).compose,
            inspection: fakeInspection([container('web')]),
            ...command,
            context: {
              ...context,
              project: { ...context.project, unresolvedDefinitions: ['compose.yaml'] },
            },
            service: 'ghost',
          }),
        ),
      Rejection,
    );

    assertEquals(unprepared.errors, [{ id: 'definition_missing', file: 'compose.yaml' }]);

    // A declared service that does not run is refused after it.
    const stopped = executing({ containers: [] });

    const idle = await assertRejects(
      () =>
        runWithTrace(stopped.trace, () =>
          Exec.execute({ ...stopped.deps, ...{ ...command, context } }),
        ),
      Rejection,
    );

    assertEquals(idle.errors, [{ id: 'target_not_running' }]);
  },
);
