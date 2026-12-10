import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Inspect } from '@/deploys/operations/ops/inspect.ts';
import { withProject } from '@/deploys/tests/fakes.ts';
import { tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: {
    argv: ['deploy-it'],
    environmentFiles: ['prod.env'],
    ops: { logs: { argv: ['logs-tail'], readOnly: true } },
  },
  broken: {
    argv: ['deploy-it'],
    environmentFiles: ['missing.env', 'loader.env'],
    ops: { plain: { script: 'plain.sh' } },
  },
};

const files = {
  'prod.env': { text: 'TOKEN=secret\n' },
  'plain.sh': { text: '#!/bin/sh\n', mode: 0o644 },
  'loader.env': { text: 'LD_PRELOAD=/lib/x.so\n' },
};

Deno.test('Ops.Inspect gives the task, its command and the values it would get', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { trace, events } = tracing();

    const inspection = await runWithTrace(trace, () =>
      Inspect.execute({ context, environment: 'production', task: 'logs', forwarded: ['-f'] }),
    );

    assertEquals(inspection, {
      definition: { argv: ['logs-tail'], readOnly: true, timeoutSeconds: 600 },
      folder: root,
      command: ['logs-tail', '-f'],
      environmentFiles: ['prod.env'],
      values: { TOKEN: 'secret' },
      refusals: [],
    });

    assertEquals(events, [
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
    ]);
  }),
);

Deno.test('Ops.Inspect gives every refusal of a run in order instead of raising it', () =>
  withProject(deploy, files, async ({ context }) => {
    const { trace, events } = tracing();

    const { refusals, values } = await runWithTrace(trace, () =>
      Inspect.execute({ context, environment: 'broken', task: 'plain', forwarded: [] }),
    );

    assertEquals(refusals, [
      { id: 'ops_script_not_executable', script: 'plain.sh' },
      { id: 'ops_environment_file_missing', file: 'missing.env' },
      { id: 'ops_environment_refused', variable: 'LD_PRELOAD' },
    ]);

    assertEquals(values, { LD_PRELOAD: '/lib/x.so' });
    assertEquals(events, [
      'Ops.Inspect started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles rejected',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Ops.Inspect completed',
    ]);
  }),
);

Deno.test('Ops.Inspect rejects an environment or a task ace.yaml does not name', () =>
  withProject(deploy, files, async ({ context }) => {
    const refusalOf = async (environment: string, task: string) => {
      const { trace, events } = tracing();

      const rejection = await assertRejects(
        () =>
          runWithTrace(trace, () => Inspect.execute({ context, environment, task, forwarded: [] })),
        Rejection,
      );

      assertEquals(events, ['Ops.Inspect started', 'Ops.Inspect rejected']);

      return rejection.errors;
    };

    assertEquals(await refusalOf('ghost', 'logs'), [{ id: 'ops_environment_unknown' }]);
    assertEquals(await refusalOf('production', 'ghost'), [{ id: 'ops_task_unknown' }]);
  }),
);
