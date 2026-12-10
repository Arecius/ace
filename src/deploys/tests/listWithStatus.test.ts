import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { DeployHistory } from '@/deploys/operations/list.ts';
import { ListWithStatus } from '@/deploys/operations/listWithStatus.ts';
import { fakeGit, fakeRunner, withProject } from '@/deploys/tests/fakes.ts';
import { contextOf, tracing } from '@/stacks/tests/fakes.ts';

const deploy = {
  production: { argv: ['deploy-it'], tags: 'off', status: 'status.sh' },
  staging: { argv: ['deploy-it'], tags: 'off' },
};

const files = { 'status.sh': { text: '#!/bin/sh\n' } };
const empty = { deploys: [], skipped: 0, pending: [] };

function listing(context: ReturnType<typeof contextOf>, root: string) {
  const { git } = fakeGit(root);
  const { runner, requests } = fakeRunner({ exitCode: 3 });
  const { trace, events } = tracing();
  const shown: DeployHistory[] = [];

  const list = (environment?: string) =>
    runWithTrace(trace, () =>
      ListWithStatus.execute({
        git,
        runner,
        signal: new AbortController().signal,
        context,
        environment,
        historyReady: (history) => shown.push(history),
      }),
    );

  return { list, requests, events, shown };
}

Deno.test('Deploys.ListWithStatus shows the history, then runs the status script', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { list, requests, events, shown } = listing(context, root);

    assertEquals(await list('production'), {
      ...empty,
      status: { exitCode: 3, warning: 'the status script exited with code 3' },
    });

    assertEquals(shown, [empty]);
    assertEquals(requests.length, 1);
    assertEquals(events, [
      'Deploys.ListWithStatus started',
      'Deploys.List started',
      'Deploys.List completed',
      'Deploys.Status started',
      'Deploys.Status completed',
      'Deploys.ListWithStatus completed',
    ]);
  }),
);

Deno.test('with no environment, or one without a status script, nothing runs', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { list, requests, shown } = listing(context, root);

    assertEquals(await list(), { ...empty, status: null });
    assertEquals(await list('staging'), { ...empty, status: null });
    assertEquals(shown, []);
    assertEquals(requests.length, 0);
  }),
);

Deno.test('a refusal of the history passes through before any script runs', () =>
  withProject(deploy, files, async ({ root, context }) => {
    const { list, requests, shown } = listing(context, root);
    const error = await assertRejects(() => list('ghost'), Rejection);

    assertEquals(error.errors, [{ id: 'deploy_environment_unknown' }]);
    assertEquals(shown, []);
    assertEquals(requests.length, 0);
  }),
);
