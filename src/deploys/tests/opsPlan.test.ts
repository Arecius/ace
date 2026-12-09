import { assertEquals, assertRejects } from '@std/assert';
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Plan } from '@/deploys/operations/ops/plan.ts';
import { withProject } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: {
    argv: ['deploy-it'],
    ops: {
      logs: { argv: ['logs-tail'], summary: 'Tail the logs', readOnly: true },
      restart: { argv: ['restart-it'], timeoutSeconds: 30 },
    },
  },
  broken: {
    argv: ['deploy-it'],
    environmentFiles: ['prod.env', 'bad.env', 'loader.env'],
    ops: {
      ghost: { script: 'ghost.sh' },
      plain: { script: 'plain.sh' },
      folder: { script: 'scripts' },
    },
  },
};

const files = {
  'plain.sh': { text: '#!/bin/sh\n', mode: 0o644 },
  'scripts/keep': { text: '' },
  'bad.env': { text: 'not a variable\n' },
  'loader.env': { text: 'LD_PRELOAD=/lib/x.so\n' },
};

const asked = { forwarded: [], yes: false, canAsk: true };

Deno.test('Ops.Plan gives what a run would start and whether it would ask', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();
    const target = { context, environment: 'production' };

    assertEquals(
      await runWithTrace(trace, () =>
        Plan.execute({ ...target, ...asked, task: 'logs', forwarded: ['-f'] }),
      ),
      {
        environment: 'production',
        task: 'logs',
        script: null,
        command: ['logs-tail', '-f'],
        summary: 'Tail the logs',
        readOnly: true,
        environmentFiles: [],
        environmentVariables: [],
        timeoutSeconds: 600,
        asks: false,
        wouldRefuse: null,
        ready: true,
      },
    );

    assertEquals(events, [
      'Ops.Plan started',
      'Ops.Inspect started',
      'Ops.Inspect completed',
      'Ops.Plan completed',
    ]);

    assertEquals(trace.report, {});

    const asks = await runWithTrace(trace, () =>
      Plan.execute({ ...target, ...asked, task: 'restart' }),
    );

    assertEquals(
      [asks.asks, asks.wouldRefuse, asks.ready, asks.timeoutSeconds],
      [true, null, true, 30],
    );

    const cannotAsk = await runWithTrace(trace, () =>
      Plan.execute({ ...target, ...asked, task: 'restart', canAsk: false }),
    );

    assertEquals(
      [cannotAsk.asks, cannotAsk.wouldRefuse, cannotAsk.ready],
      [false, { id: 'ops_confirmation_required' }, false],
    );

    const confirmed = await runWithTrace(trace, () =>
      Plan.execute({ ...target, ...asked, task: 'restart', yes: true }),
    );

    assertEquals([confirmed.asks, confirmed.wouldRefuse, confirmed.ready], [false, null, true]);
  }),
);

Deno.test('Ops.Plan rejects an environment or a task ace.yaml does not name', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    const environment = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Plan.execute({ context, ...asked, environment: 'ghost', task: 'logs' }),
        ),
      Rejection,
    );

    assertEquals(environment.errors, [{ id: 'ops_environment_unknown' }]);
    assertEquals(environment.fields, {});
    assertEquals(events, [
      'Ops.Plan started',
      'Ops.Inspect started',
      'Ops.Inspect rejected',
      'Ops.Plan rejected',
    ]);

    const task = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          Plan.execute({ context, ...asked, environment: 'production', task: 'ghost' }),
        ),
      Rejection,
    );

    assertEquals(task.errors, [{ id: 'ops_task_unknown' }]);
  }),
);

Deno.test('Ops.Plan rejects with every refusal of a run at once, and the plan', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace } = tracing();

    const environmentRefusals: RejectionError[] = [
      { id: 'ops_environment_file_missing', file: 'prod.env' },
      { id: 'ops_environment_file_malformed', file: 'bad.env' },
      { id: 'ops_environment_refused', variable: 'LD_PRELOAD' },
    ];

    const refusalsOf = async (task: string) => {
      const rejection = await assertRejects(
        () =>
          runWithTrace(trace, () =>
            Plan.execute({ context, ...asked, environment: 'broken', task }),
          ),
        Rejection,
      );

      const plan = rejection.fields.plan as Record<string, unknown>;

      assertEquals(
        [plan.task, plan.script, plan.ready],
        [task, deploy.broken.ops[task as 'ghost'].script, false],
      );

      assertEquals(plan.environmentVariables, ['LD_PRELOAD']);
      assertEquals(Object.keys(rejection.fields), ['plan']);

      return rejection.errors;
    };

    assertEquals(await refusalsOf('ghost'), [
      { id: 'ops_script_missing', script: 'ghost.sh' },
      ...environmentRefusals,
    ]);

    assertEquals(await refusalsOf('plain'), [
      { id: 'ops_script_not_executable', script: 'plain.sh' },
      ...environmentRefusals,
    ]);

    assertEquals(await refusalsOf('folder'), [
      { id: 'ops_script_not_executable', script: 'scripts', reason: 'not_regular' },
      ...environmentRefusals,
    ]);
  }),
);
