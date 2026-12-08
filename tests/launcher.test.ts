import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { denoBinDir, ownFolders, testRoot } from './helpers/testRoot.ts';

const TEST_ROOT = join(testRoot, 'launcher');
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const LAUNCHER = join(PROJECT, 'bin', 'ace');
// Deno's own directory plus system tools only.
const PATH = `${denoBinDir}:/bin:/usr/bin`;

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
  // The default cwd is the suite's own folder, which no earlier test has to create.
  await Deno.mkdir(cwd, { recursive: true });

  // Everything goes through /bin/sh (the only shell the test grants allow); sh runs the
  // launcher file by path, so symlink and $0 resolution are exercised unchanged.
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args: [executable, ...args],
    cwd,
    clearEnv: true,
    env: { HOME: join(TEST_ROOT, 'home'), PATH, ...ownFolders(), ...env },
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

Deno.test('[launcher] source grants no all-permissions and no ps or hostname', async () => {
  const source = await Deno.readTextFile(LAUNCHER);

  assert(!source.includes('--allow-all') && !/\s-A\s/.test(source));
  // Exact run grant: git and docker, the two shells and the browser openers only by absolute path;
  // no deno, no ln.
  assertEquals(source.match(/--allow-run=[^\s\\]+/g), [
    '--allow-run=git,docker,/bin/sh,/bin/bash,/usr/bin/open,/usr/bin/xdg-open',
  ]);

  assertEquals(source.includes('--allow-sys'), false);
  // The port probe binds loopback, every IPv4 interface and every IPv6 interface.
  assertStringIncludes(source, "'--allow-net=127.0.0.1,0.0.0.0,[::]'");
  // Files are unrestricted: no state directory, no write roots, no read roots.
  assertEquals(/ACE_STATE_DIR|ACE_WRITE_ROOTS|ACE_READ_ROOTS/.test(source), false);
  assertEquals(source.match(/--allow-(read|write)\b[^=]/g)?.length, 2);
  assertStringIncludes(source, '--no-prompt');

  // The installed binary is compiled with the same run grant (the `compile` task in deno.json).
  const { compile } = JSON.parse(await Deno.readTextFile(join(PROJECT, 'deno.json'))).tasks;

  assertEquals(compile.match(/--allow-run=[^\s\\]+/g), [
    '--allow-run=git,docker,/bin/sh,/bin/bash,/usr/bin/open,/usr/bin/xdg-open',
  ]);
});

// Deno's own cache, which holds the packages the suite itself just loaded.
async function dependencyCache(): Promise<string> {
  const { success, stdout } = await new Deno.Command(Deno.execPath(), {
    args: ['info', '--json', '--no-config'],
    stdout: 'piped',
    stderr: 'null',
  }).output();

  assert(success, 'deno info failed');

  return JSON.parse(new TextDecoder().decode(stdout)).denoDir;
}

Deno.test('[launcher] help works by direct path from outside the checkout', async () => {
  // Not the suite's home: it outlives a run, and a system that clears old temporary files leaves
  // its cache as empty folders Deno takes for the packages.
  const run = await launch(LAUNCHER, ['--help'], { DENO_DIR: await dependencyCache() });

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, 'workspace create <name>');
});

Deno.test('[launcher] relocated via symlink, copied to a path with spaces', async () => {
  const base = await fresh('space path');
  const copy = join(base, 'copied checkout');

  await Deno.mkdir(copy);

  for (const item of ['bin', 'src', 'deno.json', 'deno.lock', 'package.json']) {
    const cp = await new Deno.Command('/bin/sh', {
      args: ['-c', 'cp -R "$1" "$2"', 'cp', join(PROJECT, item), copy],
    }).output();

    assert(cp.success);
  }

  const link = await new Deno.Command('/bin/ln', {
    args: ['-s', join(copy, 'bin', 'ace'), join(base, 'ace-link')],
  }).output();

  assert(link.success);

  // The copy has package.json and no node_modules, as a fresh clone does, so Deno fetches the
  // packages into the home's cache. A home of its own, made anew with the folder: the suite's
  // shared home outlives a run, and a system that clears old temporary files leaves its cache as
  // empty folders Deno takes for the packages.
  const run = await launch(join(base, 'ace-link'), ['doctor', '--json'], {
    HOME: join(base, 'home'),
  });

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, '"operation":"Diagnostics.Doctor"');
});

Deno.test('[launcher] scripts/install-smoke.sh passes', async () => {
  const run = await launch(join(PROJECT, 'scripts', 'install-smoke.sh'), [], {
    SMOKE_PARENT: TEST_ROOT,
  });

  assertEquals(run.code, 0, run.output);
  assertStringIncludes(run.output, 'smoke: OK');
});

// Regression: a preexisting sentinel under the smoke parent must survive the script.
// The script now uses mktemp to create a unique disposable directory, so it never
// touches or deletes anything outside that subdirectory.
Deno.test('[launcher] smoke script preserves preexisting sentinel in parent', async () => {
  const parent = TEST_ROOT; // the smoke script's safe parent (SMOKE_PARENT)
  const sentinel = join(parent, '.smoke-sentinel-regression');

  // Create the sentinel before running the smoke script.
  await Deno.writeTextFile(sentinel, 'regression-sentinel');

  try {
    const run = await launch(join(PROJECT, 'scripts', 'install-smoke.sh'), [], {
      SMOKE_PARENT: TEST_ROOT,
    });

    assertEquals(run.code, 0, run.output);
    assertStringIncludes(run.output, 'smoke: OK');

    // The sentinel must still exist — the script never deletes it.
    const content = await Deno.readTextFile(sentinel);
    assertEquals(content, 'regression-sentinel');
  } finally {
    await Deno.remove(sentinel).catch(() => undefined);
  }
});
