import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { List } from '@/deploys/operations/ops/list.ts';
import { withProject } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  staging: { argv: ['deploy-it'] },
  production: {
    argv: ['deploy-it'],
    ops: {
      restart: { script: 'restart.sh' },
      logs: { argv: ['logs-tail'], summary: 'Tail the logs', readOnly: true },
    },
  },
};

const files = { 'restart.sh': { text: '#!/bin/sh\n# ace: Restart the app\n' } };

Deno.test('Ops.List gives the tasks of each environment by name, with their summaries', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    const production = {
      name: 'production',
      tasks: [
        { name: 'logs', readOnly: true, summary: 'Tail the logs' },
        { name: 'restart', readOnly: false, summary: 'Restart the app' },
      ],
    };

    assertEquals(await runWithTrace(trace, () => List.execute({ context })), {
      environments: [production, { name: 'staging', tasks: [] }],
    });

    assertEquals(
      await runWithTrace(trace, () => List.execute({ context, environment: 'production' })),
      {
        environments: [production],
      },
    );

    assertEquals(events, [
      'Ops.List started',
      'Ops.List completed',
      'Ops.List started',
      'Ops.List completed',
    ]);
  }),
);

Deno.test('Ops.List rejects an environment ace.yaml does not name', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => List.execute({ context, environment: 'constructor' })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'ops_environment_unknown' }]);
    assertEquals(events, ['Ops.List started', 'Ops.List rejected']);
  }),
);
