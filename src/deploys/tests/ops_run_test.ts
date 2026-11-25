import { assertEquals, assertRejects } from '@std/assert';
import { fail, Rejection, succeed } from '@/core/operation.ts';
import { type Confirm, createRun } from '@/deploys/operations/ops/run.ts';
import { fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import type { ProcessOutcome } from '@/infrastructure/process.ts';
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
  { outcome = {}, answer = succeed(true) as Awaited<ReturnType<Confirm>> } = {} as {
    outcome?: Partial<ProcessOutcome>;
    answer?: Awaited<ReturnType<Confirm>>;
  },
) {
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();
  const questions: string[] = [];

  const Run = createRun({
    runner,
    signal: new AbortController().signal,
    trace,
    confirm: (question) => {
      questions.push(question);

      return Promise.resolve(answer);
    },
  });

  const run = (task: string, input: { environment?: string; yes?: boolean } = {}) =>
    Run.execute({
      context,
      environment: 'production',
      task,
      forwarded: ['-f'],
      yes: false,
      foreground: false,
      ...input,
    });

  return { run, requests, questions, events, trace };
}

Deno.test('Ops.Run runs a read-only task from the checkout without asking', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { run, requests, questions, events, trace } = running(context);

    assertEquals(await run('logs'), { environment: 'production', task: 'logs', exitCode: 0 });
    assertEquals(questions, []);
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

    assertEquals(trace.report, { childExitCode: 0 });
    assertEquals(events, ['Ops.Run started', 'Ops.Run completed']);
  }),
);

Deno.test('Ops.Run asks before a task that changes things, unless told yes', () =>
  withProject(deploy, files, async ({ context }) => {
    const confirmed = running(context);

    assertEquals(await confirmed.run('restart'), {
      environment: 'production',
      task: 'restart',
      exitCode: 0,
    });

    assertEquals(confirmed.questions, ['Run restart on production? [y/N] ']);

    const told = running(context);

    await told.run('restart', { yes: true });

    assertEquals(told.questions, []);
    assertEquals(told.requests.length, 1);

    const declined = running(context, { answer: succeed(false) });
    const no = await assertRejects(() => declined.run('restart'), Rejection);

    assertEquals(no.errors, [{ id: 'ops_declined' }]);
    assertEquals(declined.requests, []);
    assertEquals(declined.events, ['Ops.Run started', 'Ops.Run rejected']);

    const nowhere = running(context, { answer: fail('ops_confirmation_required') });
    const unasked = await assertRejects(() => nowhere.run('restart'), Rejection);

    assertEquals(unasked.errors, [{ id: 'ops_confirmation_required' }]);
    assertEquals(nowhere.requests, []);
  }),
);

Deno.test('Ops.Run rejects what cannot start, before the question', () =>
  withProject(deploy, files, async ({ context }) => {
    const { run, requests, questions } = running(context);

    const refusalOf = async (task: string, environment = 'production') =>
      (await assertRejects(() => run(task, { environment }), Rejection)).errors;

    assertEquals(await refusalOf('logs', 'ghost'), [{ id: 'ops_environment_unknown' }]);
    assertEquals(await refusalOf('nothing'), [{ id: 'ops_task_unknown' }]);
    assertEquals(await refusalOf('ghost'), [{ id: 'ops_script_missing', script: 'ghost.sh' }]);
    assertEquals(await refusalOf('logs', 'bare'), [
      { id: 'ops_environment_file_missing', file: 'missing.env' },
    ]);

    assertEquals(requests, []);
    assertEquals(questions, []);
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
    assertEquals(failed.events, ['Ops.Run started', 'Ops.Run rejected']);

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
