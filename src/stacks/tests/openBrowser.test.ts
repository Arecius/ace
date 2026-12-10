import { assertEquals, assertRejects } from '@std/assert';
import { Rejection } from '@/core/operation.ts';
import type { ProcessOutcome, ProcessRequest } from '@/infrastructure/process/request.ts';
import { OpenBrowser } from '@/stacks/operations/openBrowser.ts';

const opener = { executable: '/usr/bin/xdg-open', env: { DISPLAY: ':1' } };

function exited(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

function runnerGiving(outcome: ProcessOutcome) {
  const requests: ProcessRequest[] = [];

  return {
    requests,
    runner: {
      run(request: ProcessRequest) {
        requests.push(request);

        return Promise.resolve(outcome);
      },
    },
  };
}

function open(outcome: ProcessOutcome, given: typeof opener | null = opener) {
  const { runner, requests } = runnerGiving(outcome);
  const { signal } = new AbortController();

  const opened = OpenBrowser.execute({
    runner,
    signal,
    url: 'http://127.0.0.1:8080/',
    cwd: '/work/shop',
    opener: given,
  });

  return { opened, requests };
}

async function rejection(outcome: ProcessOutcome, given: typeof opener | null = opener) {
  const { opened, requests } = open(outcome, given);
  const error = await assertRejects(() => opened, Rejection);

  return { error, requests };
}

Deno.test('the opener gets the URL as its only argument, with its own environment', async () => {
  const { opened, requests } = open(exited());

  await opened;

  assertEquals(requests.length, 1);
  assertEquals(requests[0].executable, '/usr/bin/xdg-open');
  assertEquals(requests[0].argv, ['http://127.0.0.1:8080/']);
  assertEquals(requests[0].cwd, '/work/shop');
  assertEquals(requests[0].env, { DISPLAY: ':1' });
  assertEquals(requests[0].timeoutMs, 10000);
});

Deno.test('a platform with no opener is unsupported_platform and starts nothing', async () => {
  const { error, requests } = await rejection(exited(), null);

  assertEquals(error.errors, [{ id: 'unsupported_platform' }]);
  assertEquals(requests.length, 0);
});

Deno.test(
  'a cancelled opener is operation_cancelled and a slow one operation_timeout',
  async () => {
    const cancelled = await rejection(exited({ exitCode: null, cancelled: true }));
    const timedOut = await rejection(exited({ exitCode: null, timedOut: true }));

    assertEquals(cancelled.error.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(timedOut.error.errors, [{ id: 'operation_timeout' }]);
  },
);

Deno.test('an opener that exits with an error is opener_failed with its output', async () => {
  const { error } = await rejection(exited({ exitCode: 3, stderr: 'no display' }));

  assertEquals(error.errors, [{ id: 'opener_failed' }]);
  assertEquals(error.details, {
    stderr: 'no display',
    exitCode: 3,
    truncated: false,
    tool: 'browser opener',
  });
});
