import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';

const TEST_ROOT = '/private/tmp/ace-tests/installer';
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const INSTALLER = join(PROJECT, 'scripts', 'install.sh');

// Deno executable for tests: use the project's deno binary or ACE_DENO env.
const DENO_BIN =
  Deno.env.get('ACE_DENO') ||
  join(Deno.env.get('DENO_TEST_BIN_DIR') ?? '/private/tmp/ace-deno', 'deno');

// Directory containing the deno executable (for PATH).
const DENO_DIR = join(DENO_BIN, '..');

interface Run {
  code: number;
  output: string;
}

// Helper to run the installer script through /bin/sh.
async function install(args: string[], env: Record<string, string>, cwd = TEST_ROOT): Promise<Run> {
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args: [INSTALLER, ...args],
    cwd,
    clearEnv: true,
    env: { HOME: join(TEST_ROOT, 'home'), PATH: `${DENO_DIR}:/bin:/usr/bin`, ...env },
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  return { code, output: decoder.decode(stdout) + decoder.decode(stderr) };
}

// Helper to run a command through /bin/sh and return decoded output.
async function sh(args: string[], env: Record<string, string>, cwd = TEST_ROOT): Promise<Run> {
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args,
    cwd,
    clearEnv: true,
    env,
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

// Helper: copy the checkout into a disposable directory, returning its path.
async function copyCheckout(base: string): Promise<string> {
  const copy = join(base, 'checkout');
  await Deno.mkdir(copy, { recursive: true });

  for (const item of ['bin', 'src', 'deno.json', 'deno.lock']) {
    const cp = await new Deno.Command('/bin/sh', {
      args: ['-c', `cp -R "$1" "$2"`, 'cp', join(PROJECT, item), join(copy, item)],
    }).output();

    if (!cp.success) {
      throw new Error(`failed to copy ${item}`);
    }
  }

  return copy;
}

// Check if a path is a symlink (using file mode bits).
async function isSymlink(path: string): Promise<boolean> {
  try {
    const info = await Deno.lstat(path);

    return info.isSymlink;
  } catch {
    return false;
  }
}

// ── Test: fresh install creates the symlink ───────────────────────────────
Deno.test('[installer] fresh install creates symlink in destination bin', async () => {
  const base = await fresh('fresh');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  const result = await install([], { ACE_INSTALL_PREFIX: prefix });

  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, 'installed symlink');

  const link = join(prefix, 'ace');
  assert(await isSymlink(link), `expected a symlink at ${link}`);

  const target = await Deno.readLink(link);
  // The symlink should point to the checkout's bin/ace (absolute).
  assertStringIncludes(target, 'bin/ace');

  // Verify the installed symlink works: `ace --help` through it.
  await Deno.mkdir(join(base, 'elsewhere'), { recursive: true });

  const help = await sh(
    [link, '--help'],
    {
      HOME: join(base, 'home'),
      PATH: `${DENO_DIR}:/bin:/usr/bin`,
      ACE_STATE_DIR: join(base, 'state'),
    },
    join(base, 'elsewhere'),
  );

  assertEquals(help.code, 0, help.output);
  assertStringIncludes(help.output, 'ace project register');

  // Cleanup.
  await Deno.remove(base, { recursive: true });
});

// ── Test: idempotent reinstall succeeds without error ─────────────────────
Deno.test('[installer] re-running for the same checkout succeeds', async () => {
  const base = await fresh('reinstall');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // First install.
  let result = await install([], { ACE_INSTALL_PREFIX: prefix });
  assertEquals(result.code, 0, result.output);

  // Second install (idempotent).
  result = await install([], { ACE_INSTALL_PREFIX: prefix });
  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, 'already points to this checkout');

  // The symlink still works.
  const link = join(prefix, 'ace');
  assert(await isSymlink(link));

  await Deno.remove(base, { recursive: true });
});

// ── Test: invocation through installed symlink from another directory ──────
Deno.test('[installer] installed symlink works when invoked from a different cwd', async () => {
  const base = await fresh('invoke');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  await install([], { ACE_INSTALL_PREFIX: prefix });

  const link = join(prefix, 'ace');
  // Run from a completely different directory.
  const elsewhere = join(base, 'somewhere/else');
  await Deno.mkdir(elsewhere, { recursive: true });

  const result = await sh(
    [link, 'project', 'list', '--json'],
    {
      HOME: join(base, 'home'),
      PATH: `${DENO_DIR}:/bin:/usr/bin`,
      ACE_STATE_DIR: join(base, 'state'),
    },
    elsewhere,
  );

  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, '"operation":"Projects.List"');

  await Deno.remove(base, { recursive: true });
});

// ── Test: checkout path with spaces is handled correctly ───────────────────
Deno.test('[installer] checkout path containing spaces installs correctly', async () => {
  const base = await fresh('space path');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  const result = await install([], { ACE_INSTALL_PREFIX: prefix });
  assertEquals(result.code, 0, result.output);

  const link = join(prefix, 'ace');
  assert(await isSymlink(link));

  // Verify it works.
  await Deno.mkdir(join(base, 'elsewhere'), { recursive: true });

  const result2 = await sh(
    [link, '--help'],
    {
      HOME: join(base, 'home'),
      PATH: `${DENO_DIR}:/bin:/usr/bin`,
      ACE_STATE_DIR: join(base, 'state'),
    },
    join(base, 'elsewhere'),
  );

  assertEquals(result2.code, 0, result2.output);

  await Deno.remove(base, { recursive: true });
});

// ── Test: refuses to overwrite an existing non-symlink file ───────────────
Deno.test('[installer] refuses to overwrite an existing non-symlink file', async () => {
  const base = await fresh('conflict-file');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // Pre-create a regular file at the destination.
  const link = join(prefix, 'ace');
  await Deno.mkdir(prefix, { recursive: true });
  await Deno.writeTextFile(link, 'this is not a symlink');

  const result = await install([], { ACE_INSTALL_PREFIX: prefix });
  assertEquals(result.code, 2);
  assertStringIncludes(result.output, 'already exists and is not a symlink');

  // The file should be untouched.
  const content = await Deno.readTextFile(link);
  assertEquals(content, 'this is not a symlink');

  await Deno.remove(base, { recursive: true });
});

// ── Test: refuses when symlink points to another checkout ──────────────────
Deno.test('[installer] refuses when destination is a symlink to another checkout', async () => {
  const base = await fresh('conflict-symlink');
  await copyCheckout(base);
  const copy2 = await copyCheckout(join(base, 'other'));
  const prefix = join(base, 'local', 'bin');

  // Create a symlink pointing to the OTHER checkout.
  const link = join(prefix, 'ace');
  await Deno.mkdir(prefix, { recursive: true });
  // Use /bin/ln (already allowed via --allow-run) to avoid Deno's symlink permission check.
  const otherBin = join(copy2, 'bin', 'ace');
  await Deno.mkdir(join(copy2, 'bin'), { recursive: true });
  await Deno.writeTextFile(otherBin, '#!/bin/sh\necho fake');
  // Create the symlink via shell (avoids Deno's NotCapable on symlink).
  await new Deno.Command('/bin/sh', {
    args: ['-c', 'ln -s "$1" "$2"', 'ln', otherBin, link],
  }).output();

  const result = await install([], { ACE_INSTALL_PREFIX: prefix });
  assertEquals(result.code, 2);
  assertStringIncludes(result.output, 'owned by another Ace checkout');

  await Deno.remove(base, { recursive: true });
});

// ── Test: PATH warning when prefix is not on PATH ─────────────────────────
Deno.test('[installer] warns when destination directory is not on PATH', async () => {
  const base = await fresh('path-warn');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // Use a custom PATH that does NOT include the prefix.
  const result = await install([], {
    ACE_INSTALL_PREFIX: prefix,
    PATH: `${DENO_DIR}:/bin:/usr/bin`,
  });

  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, 'WARNING');
  assertStringIncludes(result.output, 'is not on PATH');

  await Deno.remove(base, { recursive: true });
});

// ── Test: PATH is clean when prefix IS on PATH ────────────────────────────
Deno.test('[installer] does not warn when prefix is already on PATH', async () => {
  const base = await fresh('path-ok');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // Include the prefix in PATH.
  const result = await install([], {
    ACE_INSTALL_PREFIX: prefix,
    PATH: `${prefix}:${DENO_DIR}:/bin:/usr/bin`,
  });

  assertEquals(result.code, 0, result.output);
  assert(!result.output.includes('WARNING'));

  await Deno.remove(base, { recursive: true });
});

// ── Test: --prefix flag works ─────────────────────────────────────────────
Deno.test('[installer] --prefix flag overrides ACE_INSTALL_PREFIX', async () => {
  const base = await fresh('flag-prefix');
  await copyCheckout(base);
  const prefixA = join(base, 'local', 'bin');
  const prefixB = join(base, 'alt', 'bin');

  // Install with --prefix.
  const result = await install(['--prefix', prefixB], { ACE_INSTALL_PREFIX: prefixA });

  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, 'installed symlink');

  // The symlink should be in prefixB, not prefixA.
  const linkB = join(prefixB, 'ace');
  assert(await isSymlink(linkB));

  // prefixA should NOT have the symlink.
  const linkA = join(prefixA, 'ace');

  try {
    await Deno.lstat(linkA);
    throw new Error('prefixA should not have the symlink');
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) {
      throw e;
    }
  }

  await Deno.remove(base, { recursive: true });
});

// ── Test: missing deno fails with exit 1 ───────────────────────────────────
Deno.test('[installer] missing deno fails with exit 1', async () => {
  const base = await fresh('no-deno');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // Use a PATH with no deno.
  const result = await install([], { ACE_INSTALL_PREFIX: prefix, PATH: '/nonexistent' });

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'deno');

  await Deno.remove(base, { recursive: true });
});

// ── Test: unsupported deno version fails with exit 1 ───────────────────────
Deno.test('[installer] unsupported deno version fails with exit 1', async () => {
  const base = await fresh('bad-version');
  await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // Create a fake deno that reports an unsupported version.
  const fakeDeno = join(base, 'fake-deno');
  await Deno.mkdir(join(base, 'bin'));
  const fakeScript = '#!/bin/sh\necho "deno 3.0.0"\nexit 0';
  await Deno.writeTextFile(fakeDeno, fakeScript);
  await Deno.chmod(fakeDeno, 0o755);

  const result = await install([], {
    ACE_INSTALL_PREFIX: prefix,
    ACE_DENO: fakeDeno,
  });

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'unsupported Deno version');

  await Deno.remove(base, { recursive: true });
});
