import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { DeployHelp, OpsHelp } from '@/deploys/operations/ops/help.ts';
import { withProject } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: {
    script: 'deploy.sh',
    status: 'status.sh',
    ops: {
      restart: { script: 'restart.sh' },
      logs: { argv: ['logs-tail'], summary: 'Tail the logs' },
      prune: { argv: ['prune-it'] },
    },
  },
};

const files = {
  'deploy.sh': { text: '#!/bin/sh\n# ace: Deploy the app\n# Takes no arguments.\n\necho done\n' },
  'status.sh': { text: '#!/bin/sh\necho up\n' },
  'restart.sh': { text: '#!/bin/sh\n# ace: Restart the app\n' },
};

Deno.test('Deploys.Help gives the help of the deploy and status scripts', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    assertEquals(
      await runWithTrace(trace, () => DeployHelp.execute({ context, environment: 'production' })),
      {
        environment: 'production',
        help: [
          {
            script: 'deploy.sh',
            summary: 'Deploy the app',
            text: 'Deploy the app\nTakes no arguments.',
          },
          { script: 'status.sh', summary: null, text: null },
        ],
      },
    );

    assertEquals(events, ['Deploys.Help started', 'Deploys.Help completed']);

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => DeployHelp.execute({ context, environment: 'ghost' })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'deploy_environment_unknown' }]);
    assertEquals(events.slice(2), ['Deploys.Help started', 'Deploys.Help rejected']);
  }),
);

Deno.test('Ops.Help gives the help of a task: its script header or its summary', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();
    const target = { context, environment: 'production' };

    assertEquals(await runWithTrace(trace, () => OpsHelp.execute({ ...target, task: 'restart' })), {
      environment: 'production',
      task: 'restart',
      help: [{ script: 'restart.sh', summary: 'Restart the app', text: 'Restart the app' }],
    });

    assertEquals(await runWithTrace(trace, () => OpsHelp.execute({ ...target, task: 'logs' })), {
      environment: 'production',
      task: 'logs',
      help: [{ script: null, summary: 'Tail the logs', text: 'Tail the logs' }],
    });

    assertEquals(await runWithTrace(trace, () => OpsHelp.execute({ ...target, task: 'prune' })), {
      environment: 'production',
      task: 'prune',
      help: [{ script: null, summary: null, text: null }],
    });

    assertEquals(events.slice(0, 2), ['Ops.Help started', 'Ops.Help completed']);
  }),
);

Deno.test('Ops.Help rejects an environment or a task ace.yaml does not name', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    const environment = await assertRejects(
      () =>
        runWithTrace(trace, () => OpsHelp.execute({ context, environment: 'ghost', task: 'logs' })),
      Rejection,
    );

    assertEquals(environment.errors, [{ id: 'ops_environment_unknown' }]);
    assertEquals(events, ['Ops.Help started', 'Ops.Help rejected']);

    const task = await assertRejects(
      () =>
        runWithTrace(trace, () =>
          OpsHelp.execute({ context, environment: 'production', task: 'toString' }),
        ),
      Rejection,
    );

    assertEquals(task.errors, [{ id: 'ops_task_unknown' }]);
  }),
);
