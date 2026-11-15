import { assertEquals, assert } from '@std/assert';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { testRoot } from './helpers/test-root.ts';

await Deno.mkdir(testRoot, { recursive: true });

// A script that prints a JSON payload of the given size. The child builds the payload itself:
// passing it as an argument would exceed Linux's 128 KiB limit on a single argument.
function printLargeOutput(bytes: number): string {
  return `console.log(JSON.stringify({payload:'A'.repeat(${bytes})}))`;
}

Deno.test(
  'process adapter truncates large output but preserves tail and marks truncated',
  async () => {
    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const runner = createProcessRunner();

      // Generate 256 KiB of output — well above the 64 KiB bound

      const result = await runner.run({
        executable: Deno.execPath(),
        argv: ['eval', '--no-config', printLargeOutput(256 * 1024)],
        cwd: root,
        env: { HOME: root, PATH: Deno.env.get('PATH') ?? '' },
        stdin: 'closed',
        output: 'capture',
        timeoutMs: 10000,
        signal: new AbortController().signal,
      });

      assert(result.success);
      assertEquals(result.data.truncated, true);

      // The tail buffer should contain the last 64 KiB of output
      const expectedTailLength = 65536;

      assert(
        result.data.stdout.length >= expectedTailLength - 1024,
        `Expected stdout tail to be near ${expectedTailLength} bytes, got ${result.data.stdout.length}`,
      );

      // Truncated output is incomplete JSON — the tail may cut mid-string.
      // The important invariant: stdout is bounded, truncated flag is set.
    } finally {
      await Deno.remove(root, { recursive: true }).catch(() => {});
    }
  },
);

Deno.test('process adapter keeps memory bounded regardless of output size', async () => {
  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const runner = createProcessRunner();

    // Generate 512 KiB — well above the 64 KiB bound but within memory limits

    const result = await runner.run({
      executable: Deno.execPath(),
      argv: ['eval', '--no-config', printLargeOutput(512 * 1024)],
      cwd: root,
      env: { HOME: root, PATH: Deno.env.get('PATH') ?? '' },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal: new AbortController().signal,
    });

    assert(result.success);
    assertEquals(result.data.truncated, true);

    // The stdout should be bounded to ~64 KiB (the tail buffer)
    assert(
      result.data.stdout.length <= 65536 + 1024,
      `Expected bounded stdout (<= ~65 KiB), got ${result.data.stdout.length} bytes`,
    );

    // stderr should be empty (no errors)
    assertEquals(result.data.stderr, '');
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test('process adapter preserves stderr and exit details on truncation', async () => {
  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const runner = createProcessRunner();

    // Generate 128 KiB of stdout + some stderr

    const result = await runner.run({
      executable: Deno.execPath(),
      argv: [
        'eval',
        '--no-config',
        `console.error("stderr_warning: operation exceeded expected output"); ${printLargeOutput(128 * 1024)}`,
      ],
      cwd: root,
      env: { HOME: root, PATH: Deno.env.get('PATH') ?? '' },
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 10000,
      signal: new AbortController().signal,
    });

    assert(result.success);
    assertEquals(result.data.truncated, true);
    // stderr should still be fully captured (it's a separate stream)
    assertEquals(result.data.stderr, 'stderr_warning: operation exceeded expected output\n');
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test('process adapter keeps exactly the last captureBytes of each source', async () => {
  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const result = await createProcessRunner().run({
      executable: Deno.execPath(),
      argv: [
        'eval',
        '--no-config',
        `await Deno.stdout.write(new TextEncoder().encode('A'.repeat(300000) + 'B'.repeat(999) + 'Z'))`,
      ],
      cwd: root,
      env: { HOME: root, PATH: Deno.env.get('PATH') ?? '' },
      stdin: 'closed',
      output: 'capture',
      captureBytes: 1000,
      timeoutMs: 10000,
      signal: new AbortController().signal,
    });

    assert(result.success);
    assertEquals(result.data.truncated, true);
    assertEquals(result.data.stdout, `${'B'.repeat(999)}Z`);

    const whole = await createProcessRunner().run({
      executable: Deno.execPath(),
      argv: [
        'eval',
        '--no-config',
        `await Deno.stdout.write(new TextEncoder().encode('C'.repeat(1000)))`,
      ],
      cwd: root,
      env: { HOME: root, PATH: Deno.env.get('PATH') ?? '' },
      stdin: 'closed',
      output: 'capture',
      captureBytes: 1000,
      timeoutMs: 10000,
      signal: new AbortController().signal,
    });

    assert(whole.success);
    assertEquals(whole.data.truncated, false);
    assertEquals(whole.data.stdout, 'C'.repeat(1000));
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});
