import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import { Status } from '@/deploys/operations/status.ts';
import { fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'], environmentFiles: ['prod.env'] },
  bare: { argv: ['deploy-it'], environmentFiles: ['missing.env'] },
};

const files = {
  'prod.env': { text: 'REGION=mx\n' },
  'status.sh': { text: '#!/bin/sh\n' },
  'plain.sh': { text: '#!/bin/sh\n', mode: 0o644 },
};

function checking(context: ReturnType<typeof contextOf>, outcome: Partial<ProcessOutcome> = {}) {
  const { runner, requests } = fakeRunner(outcome);
  const { trace, events } = tracing();

  const run = (status = 'status.sh', environment = 'production', used: ProcessRunner = runner) =>
    runWithTrace(trace, () =>
      Status.execute({
        runner: used,
        signal: new AbortController().signal,
        context,
        environment,
        status,
      }),
    );

  return { run, requests, events };
}

Deno.test('Deploys.Status runs the status script from the checkout and gives its exit code', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { run, requests, events } = checking(context);

    assertEquals(await run(), { exitCode: 0 });
    assertEquals(requests.length, 1);

    const [{ argv, cwd, env, stdin, timeoutMs }] = requests;

    assertEquals(
      [argv, cwd, stdin, timeoutMs],
      [['-c', 'exec "$0" "$@"', './status.sh'], root, 'closed', 60000],
    );

    assertEquals([env?.REGION, env?.ACE_DEPLOY_ENV], ['mx', 'production']);
    assertEquals(events, [
      'Deploys.Status started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Deploys.Status completed',
    ]);
  }),
);

Deno.test('Deploys.Status turns whatever goes wrong into a warning', () =>
  withProject(deploy, files, async ({ context }) => {
    const idle = checking(context);

    assertEquals(await idle.run('ghost.sh'), {
      exitCode: null,
      warning: 'ghost.sh does not exist in the checkout',
    });

    assertEquals(await idle.run('plain.sh'), {
      exitCode: null,
      warning: 'plain.sh is not executable',
    });

    assertEquals(await idle.run('status.sh', 'bare'), {
      exitCode: null,
      warning: 'the status script did not run: deploy_environment_file_missing:missing.env',
    });

    const unstartable: ProcessRunner = {
      run: () => Promise.reject(new Rejection(['process_failed'])),
    };

    assertEquals(await idle.run('status.sh', 'production', unstartable), {
      exitCode: null,
      warning: 'the status script could not start: process_failed',
    });

    assertEquals(idle.requests, []);

    assertEquals(await checking(context, { exitCode: 2 }).run(), {
      exitCode: 2,
      warning: 'the status script exited with code 2',
    });

    assertEquals(await checking(context, { exitCode: null, signal: 'SIGKILL' }).run(), {
      exitCode: null,
      warning: 'the status script was stopped by SIGKILL',
    });

    assertEquals(await checking(context, { exitCode: null, timedOut: true }).run(), {
      exitCode: null,
      warning: 'the status script did not finish within 60 seconds',
    });
  }),
);

Deno.test('Deploys.Status rejects only the cancel of the person', () =>
  withProject(deploy, files, async ({ context }) => {
    const { run, events } = checking(context, { exitCode: null, cancelled: true });
    const rejection = await assertRejects(() => run(), Rejection);

    assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(events, [
      'Deploys.Status started',
      'Tasks.FetchEnvironmentFiles started',
      'Tasks.FetchEnvironmentFiles completed',
      'Deploys.Status rejected',
    ]);
  }),
);
