import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { denoBinDir, testRoot } from './helpers/test-root.ts';

const TEST_ROOT = join(testRoot, 'installer');
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

// The deno executable for tests, alone in its folder, so PATH can hold Deno and system tools only.
const DENO_BIN = Deno.env.get('ACE_DENO') || join(denoBinDir, 'deno');
const DENO_BIN_DIR = join(DENO_BIN, '..');
const PATH = `${DENO_BIN_DIR}:/bin:/usr/bin`;

// The marker the installer looks for in an executable an earlier install wrote.
const MARKER = 'Ace — isolated Docker Compose workspaces';

// The installer runs with HOME pointing at an empty folder, so it compiles from Deno's own cache
// (the locked dependencies and the compile runtime) instead of fetching them again.
async function dependencyCache(): Promise<string> {
  const { success, stdout } = await new Deno.Command(Deno.execPath(), {
    args: ['info', '--json', '--no-config'],
    stdout: 'piped',
    stderr: 'null',
  }).output();

  assert(success, 'deno info failed');

  return JSON.parse(new TextDecoder().decode(stdout)).denoDir;
}

interface Run {
  code: number;
  output: string;
}

// Runs a command through /bin/sh, the only shell the test grants allow, with a clean environment.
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

// Runs the installer of a checkout copy, so `deno task compile` writes dist/ inside the test root.
async function install(checkout: string, args: string[], env: Record<string, string>) {
  return sh([join(checkout, 'scripts', 'install.sh'), ...args], {
    HOME: join(TEST_ROOT, 'home'),
    PATH,
    DENO_DIR: await dependencyCache(),
    ...env,
  });
}

// Runs an installed executable from `cwd`; sh execs it, since the test grants allow only sh.
function runInstalled(executable: string, args: string[], cwd: string): Promise<Run> {
  return sh(
    ['-c', 'exec "$0" "$@"', executable, ...args],
    { HOME: cwd, PATH: '/bin:/usr/bin' },
    cwd,
  );
}

async function fresh(name: string): Promise<string> {
  const dir = join(TEST_ROOT, name);
  await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  await Deno.mkdir(dir, { recursive: true });

  return dir;
}

// A copy of what the installer needs from the checkout, in a folder whose name has a space.
async function copyCheckout(base: string): Promise<string> {
  const copy = join(base, 'ace checkout');
  await Deno.mkdir(copy, { recursive: true });

  for (const item of ['bin', 'scripts', 'skills', 'src', 'deno.json', 'deno.lock']) {
    const cp = await new Deno.Command('/bin/sh', {
      args: ['-c', `cp -R "$1" "$2"`, 'cp', join(PROJECT, item), join(copy, item)],
    }).output();

    if (!cp.success) {
      throw new Error(`failed to copy ${item}`);
    }
  }

  return copy;
}

async function symlink(target: string, path: string): Promise<void> {
  const ln = await new Deno.Command('/bin/sh', {
    args: ['-c', 'ln -s "$1" "$2"', 'ln', target, path],
  }).output();

  assert(ln.success);
}

async function missing(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null)) === null;
}

// Compiling takes seconds, so one checkout is installed once and every step reuses it.
Deno.test(
  '[installer] compiles the checkout into one executable and replaces earlier installs',
  async (t) => {
    const base = await fresh('install');
    const checkout = await copyCheckout(base);
    const prefix = join(base, 'local', 'bin');
    const installed = join(prefix, 'ace');
    const elsewhere = join(base, 'somewhere', 'else');

    await Deno.mkdir(elsewhere, { recursive: true });

    try {
      await t.step('a fresh install copies the compiled binary into the destination', async () => {
        const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix });

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, `installed ${installed}`);
        // The destination is not on PATH, so the installer says how to add it.
        assertStringIncludes(result.output, 'WARNING');
        assertStringIncludes(result.output, 'is not on PATH');

        const info = await Deno.lstat(installed);

        assert(info.isFile, 'the install is a regular file, not a link');
        assertEquals(
          await Deno.readFile(installed),
          await Deno.readFile(join(checkout, 'dist', 'ace')),
        );

        // Nothing is left behind next to it.
        assertEquals(
          [...Deno.readDirSync(prefix)].map((entry) => entry.name),
          ['ace'],
        );
      });

      await t.step('the installed binary runs from another directory without Deno', async () => {
        const help = await runInstalled(installed, ['--help'], elsewhere);

        assertEquals(help.code, 0, help.output);
        assertStringIncludes(help.output, MARKER);
        assertStringIncludes(help.output, 'workspace create <name>');

        const doctor = await runInstalled(installed, ['doctor', '--json'], elsewhere);

        assertEquals(doctor.code, 0, doctor.output);
        assertStringIncludes(doctor.output, '"operation":"Diagnostics.Doctor"');
      });

      await t.step('running it again replaces the earlier binary', async () => {
        const result = await install(checkout, [], {
          ACE_INSTALL_PREFIX: prefix,
          PATH: `${prefix}:${PATH}`,
        });

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, `installed ${installed}`);
        // The destination is on PATH now: no warning.
        assert(!result.output.includes('WARNING'), result.output);
        assert((await Deno.lstat(installed)).isFile);
        assertEquals((await runInstalled(installed, ['--help'], elsewhere)).code, 0);
      });

      // A UTF-8 locale makes grep treat the binary's invalid byte sequences as unmatchable.
      await t.step('a UTF-8 locale still recognizes the earlier binary', async () => {
        const before = (await Deno.stat(installed)).mtime;

        const result = await install(checkout, [], {
          ACE_INSTALL_PREFIX: prefix,
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
        });

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, `installed ${installed}`);
        assert(!result.output.includes('is not Ace'), result.output);
        assert((await Deno.stat(installed)).mtime! > before!, 'the binary was replaced');
      });

      await t.step(
        '--prefix wins over ACE_INSTALL_PREFIX and replaces a link to an Ace checkout',
        async () => {
          const other = join(base, 'alt', 'bin');
          const launcher = join(checkout, 'bin', 'ace');
          const launcherBefore = await Deno.readFile(launcher);

          await Deno.mkdir(other, { recursive: true });
          await Deno.remove(installed);
          await symlink(launcher, join(other, 'ace'));

          const result = await install(checkout, ['--prefix', other], {
            ACE_INSTALL_PREFIX: prefix,
          });

          assertEquals(result.code, 0, result.output);
          assert(await missing(installed), 'ACE_INSTALL_PREFIX was not used');

          const replaced = await Deno.lstat(join(other, 'ace'));

          assert(replaced.isFile, 'the link was replaced by the binary');
          // Replacing the link leaves the checkout it pointed to alone.
          assertEquals(await Deno.readFile(launcher), launcherBefore);
          assertEquals((await runInstalled(join(other, 'ace'), ['--help'], elsewhere)).code, 0);
        },
      );
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  },
);

// ── Refusals: they happen before anything is compiled ─────────────────────

Deno.test('[installer] refuses to overwrite a file that is not Ace', async () => {
  const base = await fresh('conflict-file');
  const checkout = await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');
  const target = join(prefix, 'ace');

  await Deno.mkdir(prefix, { recursive: true });
  await Deno.writeTextFile(target, '#!/bin/sh\necho another tool called ace\n');

  const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix });

  assertEquals(result.code, 2, result.output);
  assertStringIncludes(result.output, 'already exists and is not Ace');
  assertEquals(await Deno.readTextFile(target), '#!/bin/sh\necho another tool called ace\n');
  assert(await missing(join(checkout, 'dist')), 'nothing was compiled');

  await Deno.remove(base, { recursive: true });
});

Deno.test('[installer] refuses a link to something other than an Ace checkout', async () => {
  const base = await fresh('conflict-symlink');
  const checkout = await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');
  const target = join(prefix, 'ace');

  // A launcher named ace whose folder is not an Ace checkout (no src/cli.ts beside bin/).
  const foreign = join(base, 'other', 'bin', 'ace');

  await Deno.mkdir(join(base, 'other', 'bin'), { recursive: true });
  await Deno.writeTextFile(foreign, '#!/bin/sh\necho fake\n');
  await Deno.mkdir(prefix, { recursive: true });
  await symlink(foreign, target);

  const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix });

  assertEquals(result.code, 2, result.output);
  assertStringIncludes(result.output, 'is a link to something other than an Ace checkout');
  assertEquals(await Deno.readLink(target), foreign);
  assertEquals(await Deno.readTextFile(foreign), '#!/bin/sh\necho fake\n');
  assert(await missing(join(checkout, 'dist')), 'nothing was compiled');

  await Deno.remove(base, { recursive: true });
});

// ── Preconditions ─────────────────────────────────────────────────────────

Deno.test('[installer] missing deno fails with exit 1', async () => {
  const base = await fresh('no-deno');
  const checkout = await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // A PATH with no deno.
  const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix, PATH: '/nonexistent' });

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'deno');
  assert(await missing(prefix));

  await Deno.remove(base, { recursive: true });
});

Deno.test('[installer] unsupported deno version fails with exit 1', async () => {
  const base = await fresh('bad-version');
  const checkout = await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  // A fake deno that reports an unsupported version.
  const fakeDeno = join(base, 'fake-deno');
  await Deno.writeTextFile(fakeDeno, '#!/bin/sh\necho "deno 3.0.0"\nexit 0');
  await Deno.chmod(fakeDeno, 0o755);

  const result = await install(checkout, [], {
    ACE_INSTALL_PREFIX: prefix,
    ACE_DENO: fakeDeno,
  });

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'unsupported Deno version');
  assert(await missing(prefix));

  await Deno.remove(base, { recursive: true });
});

Deno.test('[installer] a relative destination fails with exit 1', async () => {
  const base = await fresh('relative-prefix');
  const checkout = await copyCheckout(base);

  const result = await install(checkout, ['--prefix', 'relative/bin'], {});

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'must be an absolute path');

  await Deno.remove(base, { recursive: true });
});
