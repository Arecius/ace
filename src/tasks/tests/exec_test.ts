import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import {
  container,
  contextOf,
  fakeCompose,
  fakeInspection,
  tracing,
} from '@/stacks/tests/fakes.ts';
import { createExec } from '@/tasks/operations/exec.ts';

const input = {
  invocation: { directory: '/work/shop', prefix: [], environment: {} },
  composeProject: 'ace-shop-feature-abcd1234',
  service: 'web',
  argv: ['ls', '-la'],
  environment: { RAILS_ENV: 'test' },
  timeoutMs: 1000,
};

function executing({ exitCode = 0, containers = [container('web')] } = {}) {
  const { compose, commands } = fakeCompose({ answer: () => ({ exitCode }) });
  const { trace, events } = tracing();
  const Exec = createExec({ compose, inspection: fakeInspection(containers), trace });

  return { Exec, commands, events, trace };
}

Deno.test('Tasks.Exec runs the command in the running service, with its environment', async () => {
  const plain = executing();

  assertEquals(await plain.Exec.execute(input), undefined);
  assertEquals(plain.commands, [['exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);
  assertEquals(plain.events, ['Tasks.Exec started', 'Tasks.Exec completed']);
  assertEquals(plain.trace.report, {});

  const interactive = executing();

  await interactive.Exec.execute({ ...input, interactive: true });
  assertEquals(interactive.commands, [['exec', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);
});

Deno.test(
  'Tasks.Exec rejects a service with no running container before Compose runs',
  async () => {
    const stopped = executing({
      containers: [container('web', { Status: 'exited', ExitCode: 0 })],
    });

    const exited = await assertRejects(() => stopped.Exec.execute(input), Rejection);

    assertEquals(exited.errors, [{ id: 'target_not_running' }]);
    assertEquals(stopped.commands, []);
    assertEquals(stopped.events, ['Tasks.Exec started', 'Tasks.Exec rejected']);

    const other = executing({ containers: [container('db')] });
    const absent = await assertRejects(() => other.Exec.execute(input), Rejection);

    assertEquals(absent.errors, [{ id: 'target_not_running' }]);
    assertEquals(other.commands, []);
  },
);

Deno.test('Tasks.Exec rejects a command that exits with an error, with its exit code', async () => {
  const { Exec, events } = executing({ exitCode: 3 });
  const rejection = await assertRejects(() => Exec.execute(input), Rejection);

  assertEquals(rejection.errors, [{ id: 'task_failed' }]);
  assertEquals(rejection.fields, { childExitCode: 3 });
  assertEquals(rejection.details, { stderr: '', exitCode: 3, truncated: false });
  assertEquals(events, ['Tasks.Exec started', 'Tasks.Exec rejected']);
});

Deno.test(
  'Tasks.Exec says what an ended exec leaves running, and passes on a refusal',
  async () => {
    const refusing = (error: string) =>
      createExec({
        compose: { command: () => Promise.reject(new Rejection([error])) } as unknown as Compose,
        inspection: fakeInspection([container('web')]),
        trace: tracing().trace,
      });

    for (const error of ['operation_timeout', 'operation_cancelled']) {
      const ended = await assertRejects(() => refusing(error).execute(input), Rejection);

      assertEquals(ended.errors, [{ id: error }]);
      assertEquals(ended.fields, { limitations: ['exec_descendants_not_terminated'] });
    }

    const unavailable = await assertRejects(
      () => refusing('docker_unavailable').execute(input),
      Rejection,
    );

    assertEquals(unavailable.errors, [{ id: 'docker_unavailable' }]);
    assertEquals(unavailable.fields, {});

    const { compose, commands } = fakeCompose();

    const unlisted = await assertRejects(
      () =>
        createExec({
          compose,
          inspection: {
            listByLabel: () => Promise.reject(new Rejection(['docker_inspect_failed'])),
          } as unknown as DockerInspection,
          trace: tracing().trace,
        }).execute(input),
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

    assertEquals(await known.Exec.execute({ ...command, context }), undefined);
    assertEquals(known.commands, [['exec', '-T', '-e', 'RAILS_ENV=test', 'web', 'ls', '-la']]);

    const ghost = executing({ containers: [container('ghost')] });

    const unknown = await assertRejects(
      () => ghost.Exec.execute({ ...command, context, service: 'ghost' }),
      Rejection,
    );

    assertEquals(unknown.errors, [{ id: 'service_unknown' }]);
    assertEquals(unknown.fields, {});
    assertEquals(ghost.commands, []);
    assertEquals(ghost.events, ['Tasks.Exec started', 'Tasks.Exec rejected']);

    // What Compose refuses of the workspace comes before the service is looked at.
    const { trace } = tracing();

    const unprepared = await assertRejects(
      () =>
        createExec({
          compose: fakeCompose({ refusal: { id: 'definition_missing', file: 'compose.yaml' } })
            .compose,
          inspection: fakeInspection([container('web')]),
          trace,
        }).execute({ ...command, context, service: 'ghost' }),
      Rejection,
    );

    assertEquals(unprepared.errors, [{ id: 'definition_missing', file: 'compose.yaml' }]);

    // A declared service that does not run is refused after it.
    const stopped = executing({ containers: [] });

    const idle = await assertRejects(
      () => stopped.Exec.execute({ ...command, context }),
      Rejection,
    );

    assertEquals(idle.errors, [{ id: 'target_not_running' }]);
  },
);
