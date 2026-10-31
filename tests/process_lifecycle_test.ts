import { assert, assertEquals } from '@std/assert';
import { dirname } from '@std/path';
import { createPresenter } from '@/cli/present.ts';
import { createStyle } from '@/cli/style.ts';
import { createProcessRunner, processSucceeded } from '@/infrastructure/process.ts';
import { testRoot } from './helpers/test-root.ts';

Deno.test('source subprocess timeout and pre-cancellation cannot report success', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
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
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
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

// More than any pipe holds, on both streams, so a child nobody drains would never reach its end.
const floodBoth = `
  const line = 'x'.repeat(1023) + '\\n';
  for (let i = 0; i < 512; i++) {
    Deno.stdout.writeSync(new TextEncoder().encode(line));
    Deno.stderr.writeSync(new TextEncoder().encode(line));
  }
`;

async function flood(root: string, runner: ReturnType<typeof createProcessRunner>, group: boolean) {
  return await runner.run({
    executable: Deno.execPath(),
    argv: ['eval', '--no-config', floodBoth],
    cwd: root,
    env: { HOME: root, PATH: dirname(Deno.execPath()) },
    stdin: 'closed',
    output: 'stream',
    timeoutMs: 20000,
    signal: new AbortController().signal,
    group,
  });
}

for (const group of [false, true]) {
  Deno.test(`a sink that fails stops only its own output (group: ${group})`, async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const delivered = { stdout: 0, stderr: 0, closed: 0 };

    const runner = createProcessRunner({
      sink: {
        write: (bytes, source) => {
          delivered[source] += bytes.length;

          return source === 'stdout'
            ? Promise.reject(new Deno.errors.BrokenPipe('gone'))
            : Promise.resolve();
        },
        close: () => {
          delivered.closed += 1;

          return Promise.reject(new Deno.errors.BrokenPipe('gone'));
        },
      },
    });

    try {
      const result = await flood(root, runner, group);

      assert(result.success);
      assertEquals(result.data.exitCode, 0);
      assertEquals(result.data.truncated, true);
      assertEquals(result.data.stdout.length, 65536);
      // The failing stream got one chunk and no close; the other got all of it.
      assert(delivered.stdout <= 65536, String(delivered.stdout));
      assertEquals(delivered.stderr, 512 * 1024);
      assertEquals(delivered.closed, 1);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

// `ace run` and the status script use this presenter, with the writers of `outputTo` behind it.
Deno.test('a presenter whose writer throws does not end the run', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const style = createStyle(false);

  const gone = () => {
    throw new Deno.errors.BrokenPipe('gone');
  };

  const runner = createProcessRunner({
    sink: createPresenter({
      json: false,
      raw: false,
      logs: false,
      styles: { stdout: style, stderr: style },
      stdout: gone,
      stderr: gone,
    }),
  });

  try {
    const result = await flood(root, runner, true);

    assert(result.success);
    assertEquals(result.data.exitCode, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
