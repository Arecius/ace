import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';

const TEST_ROOT = '/private/tmp/ace-tests/p6';
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const LAUNCHER = join(PROJECT, 'bin', 'ace');
// Deno's own directory plus system tools only: Node is absent from the runtime PATH.
const PATH = `${Deno.env.get('DENO_TEST_BIN_DIR') ?? '/private/tmp/ace-deno'}:/bin:/usr/bin`;

interface Run {
  code: number;
  output: string;
}

async function launch(
  executable: string,
  args: string[],
  env: Record<string, string>,
  cwd = TEST_ROOT,
): Promise<Run> {
  // Everything goes through /bin/sh (the only shell the test grants allow); sh runs the
  // launcher file by path, so symlink and $0 resolution are exercised unchanged.
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args: [executable, ...args],
    cwd,
    clearEnv: true,
    env: { HOME: join(TEST_ROOT, 'home'), PATH, ...env },
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  return { code, output: decoder.decode(stdout) + decoder.decode(stderr) };
}

async function fresh(name: string): Promise<string> {
  const dir = join(TEST_ROOT, name);

  await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  await Deno.mkdir(dir, { recursive: true });

  return dir;
}

Deno.test('[p6/launcher] source grants no all-permissions and grants ps', async () => {
  const source = await Deno.readTextFile(LAUNCHER);

  assert(!source.includes('--allow-all') && !/\s-A\s/.test(source));
  // Exact run grant: the browser openers only by absolute path, never a PATH name or a shell.
  assertEquals(source.match(/--allow-run=[^\s\\]+/g), [
    '--allow-run=deno,git,docker,/bin/ln,ps,/usr/bin/open,/usr/bin/xdg-open',
  ]);

  assertStringIncludes(source, '--allow-net=127.0.0.1');
  assertStringIncludes(source, '--no-prompt');
});

Deno.test('[p6/launcher] help works by direct path from outside the checkout', async () => {
  const state = await fresh('direct-state');
  const run = await launch(LAUNCHER, ['--help'], { ACE_STATE_DIR: state });

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, 'ace project register');
});

Deno.test('[p6/launcher] relocated via symlink, copied to a path with spaces', async () => {
  const base = await fresh('space path');
  const copy = join(base, 'copied checkout');
  const state = join(base, 'state dir');

  await Deno.mkdir(copy);
  await Deno.mkdir(state);

  for (const item of ['bin', 'src', 'deno.json', 'deno.lock']) {
    const cp = await new Deno.Command('/bin/sh', {
      args: ['-c', 'cp -R "$1" "$2"', 'cp', join(PROJECT, item), copy],
    }).output();

    assert(cp.success);
  }

  const link = await new Deno.Command('/bin/ln', {
    args: ['-s', join(copy, 'bin', 'ace'), join(base, 'ace-link')],
  }).output();

  assert(link.success);

  const run = await launch(join(base, 'ace-link'), ['project', 'list', '--json'], {
    ACE_STATE_DIR: state,
  });

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, '"operation":"Projects.List"');
});

Deno.test('[p6/launcher] denied and invalid roots fail with exit 3 and no mutation', async () => {
  const base = await fresh('denied');
  const readonly = join(base, 'readonly');
  const state = join(base, 'state');

  await Deno.mkdir(readonly);
  await Deno.mkdir(state);
  await Deno.chmod(readonly, 0o555);

  try {
    const cases: [string, Record<string, string>, string][] = [
      ['state dir under read-only parent', { ACE_STATE_DIR: join(readonly, 's') }, 'not writable'],
      ['read-only write root', { ACE_STATE_DIR: state, ACE_WRITE_ROOTS: readonly }, 'not writable'],
      [
        'missing write root',
        { ACE_STATE_DIR: state, ACE_WRITE_ROOTS: join(base, 'nope') },
        'does not exist',
      ],
      ['relative state dir', { ACE_STATE_DIR: 'relative' }, 'absolute'],
      ['comma in write root', { ACE_STATE_DIR: state, ACE_WRITE_ROOTS: `${base}/a,b` }, 'comma'],
      [
        'missing read root',
        { ACE_STATE_DIR: state, ACE_READ_ROOTS: join(base, 'nope') },
        'read root',
      ],
    ];

    for (const [name, env, message] of cases) {
      const run = await launch(LAUNCHER, ['--help'], env);

      assertEquals(run.code, 3, `${name}: ${run.output}`);
      assertStringIncludes(run.output, message, name);
    }

    assertEquals((await Array.fromAsync(Deno.readDir(readonly))).length, 0);
    assertEquals((await Array.fromAsync(Deno.readDir(state))).length, 0);
  } finally {
    await Deno.chmod(readonly, 0o755);
  }
});

Deno.test(
  '[p6/launcher] explicit read roots and colon-separated write roots are accepted',
  async () => {
    const base = await fresh('roots');
    const state = join(base, 'state');
    const write = join(base, 'workspace root');

    await Deno.mkdir(state);
    await Deno.mkdir(write);

    const run = await launch(LAUNCHER, ['project', 'list', '--json'], {
      ACE_STATE_DIR: state,
      ACE_WRITE_ROOTS: write,
      ACE_READ_ROOTS: base,
    });

    assertEquals(run.code, 0, run.output);
  },
);

Deno.test('[p6/launcher] scripts/install-smoke.sh passes', async () => {
  const run = await launch(join(PROJECT, 'scripts', 'install-smoke.sh'), [], {});

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, 'smoke: OK');
});

// Regression: a preexisting sentinel under the smoke parent must survive the script.
// The script now uses mktemp to create a unique disposable directory, so it never
// touches or deletes anything outside that subdirectory.
Deno.test('[p6/launcher] smoke script preserves preexisting sentinel in parent', async () => {
  const parent = TEST_ROOT; // /private/tmp/ace-tests (the smoke script's safe parent)
  const sentinel = join(parent, '.smoke-sentinel-regression');

  // Create the sentinel before running the smoke script.
  await Deno.writeTextFile(sentinel, 'regression-sentinel');

  try {
    const run = await launch(join(PROJECT, 'scripts', 'install-smoke.sh'), [], {});

    assertEquals(run.code, 0, run.output);
    assertStringIncludes(run.output, 'smoke: OK');

    // The sentinel must still exist — the script never deletes it.
    const content = await Deno.readTextFile(sentinel);
    assertEquals(content, 'regression-sentinel');
  } finally {
    await Deno.remove(sentinel).catch(() => undefined);
  }
});
