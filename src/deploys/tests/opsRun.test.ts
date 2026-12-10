import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Run } from '@/deploys/operations/ops/run.ts';
import { fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import type { ProcessOutcome } from '@/infrastructure/process/request.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: {
    argv: ['deploy-it'],
    environmentFiles: ['prod.env'],
    ops: {
      logs: { argv: ['logs-tail'], readOnly: true, timeoutSeconds: 30 },
      restart: { argv: ['restart-it'] },
      ghost: { script: 'ghost.sh', readOnly: true },
    },
  },
  bare: { argv: ['deploy-it'], environmentFiles: ['missing.env'], ops: { logs: { argv: ['x'] } } },
};

const files = { 'prod.env': { text: 'REGION=mx\n' } };

function running(
  context: ReturnType<typeof contextOf>,
  { outcome = {} }: { outcome?: Partial<ProcessOutcome> } = {},
) {
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();

  const run = (task: string, input: { environment?: string; confirmed?: boolean } = {}) =>
    runWithTrace(trace, () =>
      Run.execute({
        runner,
        signal: new AbortController().signal,
        context,
        environment: 'production',
        task,
        forwarded: ['-f'],
        confirmed: false,
        foreground: false,
        ...input,
      }),
    );

  return { run, requests, events, trace };
}

Deno.test('Ops.Run runs a read-only task from the checkout without asking', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { run, requests, events, trace } = running(context);

    assertEquals(await run('logs'), { environment: 'production', task: 'logs', exitCode: 0 });
    assertEquals(requests.length, 1);

    const [{ argv, cwd, env, stdin, timeoutMs }] = requests;

    assertEquals(
      [requests[0].executable, argv, cwd, stdin, timeoutMs],
      ['/bin/sh', ['-c', 'exec "$0" "$@"', 'logs-tail', '-f'], root, 'inherit', 30000],
    );

    assertEquals(
      [env?.REGION, env?.ACE_OPS_TASK, env?.ACE_DEPLOY_ENV, env?.ACE_PROJECT_ROOT],
      ['mx', 'logs', 'production', root],
    );

    // The exit code is in what it returns; the command line puts it in the report.
    assertEquals(trace.report, {});
    assertEquals(events, [
      'Ops.Run started',
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
      'Ops.Run completed',
    ]);
  }),
);

Deno.test('Ops.Run runs a task that changes things only when the run is confirmed', () =>
  withProject(deploy, files, async ({ context }) => {
    const confirmed = running(context);

    assertEquals(await confirmed.run('restart', { confirmed: true }), {
      environment: 'production',
      task: 'restart',
      exitCode: 0,
    });

    assertEquals(confirmed.requests.length, 1);
    assertEquals(confirmed.requests[0].argv, ['-c', 'exec "$0" "$@"', 'restart-it', '-f']);
    assertEquals(confirmed.events, [
      'Ops.Run started',
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
      'Ops.Run completed',
    ]);

    const unconfirmed = running(context);

    const refused = await assertRejects(
      () => unconfirmed.run('restart', { confirmed: false }),
      Rejection,
    );

    assertEquals(refused.errors, [{ id: 'ops_confirmation_required' }]);
    assertEquals(refused.fields, {});
    assertEquals(unconfirmed.requests, []);
    assertEquals(unconfirmed.events, [
      'Ops.Run started',
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
      'Ops.Run rejected',
    ]);

    // A read-only task needs no confirmation either way.
    const readOnly = running(context);

    assertEquals((await readOnly.run('logs', { confirmed: true })).exitCode, 0);
    assertEquals(readOnly.requests.length, 1);
  }),
);

Deno.test('Ops.Run rejects what cannot start, before the confirmation', () =>
  withProject(deploy, files, async ({ context }) => {
    const { run, requests } = running(context);

    const refusalOf = async (task: string, environment = 'production') =>
      (await assertRejects(() => run(task, { environment }), Rejection)).errors;

    assertEquals(await refusalOf('logs', 'ghost'), [{ id: 'ops_environment_unknown' }]);
    assertEquals(await refusalOf('nothing'), [{ id: 'ops_task_unknown' }]);
    assertEquals(await refusalOf('ghost'), [{ id: 'ops_script_missing', script: 'ghost.sh' }]);
    assertEquals(await refusalOf('logs', 'bare'), [
      { id: 'ops_environment_file_missing', file: 'missing.env' },
    ]);

    assertEquals(requests, []);
  }),
);

Deno.test('Ops.Run rejects a task that failed, was cancelled or ran out of time', () =>
  withProject(deploy, files, async ({ context }) => {
    const failed = running(context, { outcome: { exitCode: 2 } });
    const rejection = await assertRejects(() => failed.run('logs'), Rejection);

    assertEquals(rejection.errors, [{ id: 'ops_failed' }]);
    assertEquals(rejection.fields, { childExitCode: 2 });
    assertEquals(rejection.details, { stderr: '', exitCode: 2, truncated: false });
    assertEquals(failed.trace.report, {});
    assertEquals(failed.events, [
      'Ops.Run started',
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
      'Ops.Run rejected',
    ]);

    const cancelled = running(context, { outcome: { exitCode: null, cancelled: true } });
    const stopped = await assertRejects(() => cancelled.run('logs'), Rejection);

    assertEquals(stopped.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(stopped.fields, { childExitCode: null });
    assertEquals(stopped.details, undefined);

    const late = running(context, { outcome: { exitCode: 143, timedOut: true } });
    const timedOut = await assertRejects(() => late.run('logs'), Rejection);

    assertEquals(timedOut.errors, [{ id: 'operation_timeout' }]);
    assertEquals(timedOut.fields, { childExitCode: 143 });
  }),
);
