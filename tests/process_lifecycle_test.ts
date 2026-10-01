import { assert, assertEquals } from '@std/assert';
import { dirname } from '@std/path';
import { createProcessRunner, processSucceeded } from '@/infrastructure/process.ts';

Deno.test('source subprocess timeout and pre-cancellation cannot report success', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const runner = createProcessRunner();

  const request = {
    executable: Deno.execPath(),
    argv: ['eval', '--no-config', 'setInterval(() => {}, 1000);'],
    cwd: root,
    env: { HOME: root, PATH: dirname(Deno.execPath()) },
    stdin: 'closed' as const,
    output: 'capture' as const,
    timeoutMs: 100,
    signal: new AbortController().signal,
  };

  try {
    const timedOut = await runner.run(request);
    assert(timedOut.success);
    assertEquals(timedOut.data.timedOut, true);
    assertEquals(processSucceeded(timedOut.data), false);

    const controller = new AbortController();
    controller.abort();
    const cancelled = await runner.run({ ...request, signal: controller.signal });
    assert(cancelled.success);
    assertEquals(cancelled.data.cancelled, true);
    assertEquals(cancelled.data.exitCode, null);
    assertEquals(processSucceeded(cancelled.data), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a subprocess without a deadline runs until its AbortSignal cancels it', async () => {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const root = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
  const controller = new AbortController();
  const started = Date.now();

  try {
    // Abort well after the 100 ms deadline the timeout test uses; with no deadline only this ends it.
    const aborting = setTimeout(() => controller.abort(), 400);

    const outcome = await createProcessRunner().run({
      executable: Deno.execPath(),
      argv: ['eval', '--no-config', 'setInterval(() => {}, 1000);'],
      cwd: root,
      env: { HOME: root, PATH: dirname(Deno.execPath()) },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: null,
      signal: controller.signal,
    });

    clearTimeout(aborting);
    assert(outcome.success);
    assertEquals(outcome.data.timedOut, false);
    assertEquals(outcome.data.cancelled, true);
    assertEquals(outcome.data.exitCode, null);
    assert(Date.now() - started >= 400, 'the child must run until the abort');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
