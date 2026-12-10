import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { skillFiles } from './helpers/skillFiles.ts';
import { denoBinDir, testRoot } from './helpers/testRoot.ts';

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
// `script` is the path inside the checkout: the root `install` or the older `scripts/install.sh`.
async function install(
  checkout: string,
  args: string[],
  env: Record<string, string>,
  script = 'install',
) {
  return sh([join(checkout, script), ...args], {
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
// package.json comes along and node_modules does not, as in a fresh clone.
async function copyCheckout(base: string): Promise<string> {
  const copy = join(base, 'ace checkout');
  await Deno.mkdir(copy, { recursive: true });

  const items = ['bin', 'install', 'scripts', 'skills', 'src', 'deno.json', 'deno.lock'];

  for (const item of [...items, 'package.json']) {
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

      await t.step('the installed binary installs the whole skill it carries', async () => {
        const result = await runInstalled(installed, ['skill', 'install', '--quiet'], elsewhere);

        assertEquals(result.code, 0, result.output);
        assertEquals(
          await skillFiles(join(elsewhere, '.claude', 'skills', 'ace')),
          await skillFiles(join(PROJECT, 'skills', 'ace')),
        );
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

      await t.step('the dist/ace built above is reused without Deno', async () => {
        const distBefore = await Deno.readFile(join(checkout, 'dist', 'ace'));
        const before = (await Deno.stat(join(checkout, 'dist', 'ace'))).mtime;

        // PATH has no deno, so a compile would fail.
        const result = await install(checkout, [], {
          ACE_INSTALL_PREFIX: prefix,
          PATH: '/bin:/usr/bin',
        });

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, 'using existing dist/ace (pass --build to rebuild)');
        assertStringIncludes(result.output, 'deno not found (needed only to build Ace');
        assert(!result.output.includes('compiling'), result.output);
        assertEquals(await Deno.readFile(join(checkout, 'dist', 'ace')), distBefore);
        assertEquals((await Deno.stat(join(checkout, 'dist', 'ace'))).mtime, before);
        assertEquals((await runInstalled(installed, ['--help'], elsewhere)).code, 0);
      });

      await t.step('the older scripts/install.sh runs the same installer', async () => {
        const result = await install(
          checkout,
          [],
          { ACE_INSTALL_PREFIX: prefix, PATH: '/bin:/usr/bin' },
          join('scripts', 'install.sh'),
        );

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, 'using existing dist/ace');
        assertStringIncludes(result.output, `installed ${installed}`);
      });

      await t.step('--build compiles again even though dist/ace exists', async () => {
        const before = (await Deno.stat(join(checkout, 'dist', 'ace'))).mtime;

        const result = await install(checkout, ['--build'], { ACE_INSTALL_PREFIX: prefix });

        assertEquals(result.code, 0, result.output);
        assertStringIncludes(result.output, 'compiling');
        assert(!result.output.includes('using existing dist/ace'), result.output);
        assertStringIncludes(result.output, 'deno found (');
        assert(
          (await Deno.stat(join(checkout, 'dist', 'ace'))).mtime! > before!,
          'dist/ace was compiled again',
        );

        assertEquals((await runInstalled(installed, ['--help'], elsewhere)).code, 0);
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

  // A PATH with system tools only, no deno.
  const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix, PATH: '/bin:/usr/bin' });

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'deno');
  assert(await missing(prefix));

  await Deno.remove(base, { recursive: true });
});

Deno.test('[installer] missing deno is fine when dist/ace already exists', async () => {
  const base = await fresh('no-deno-prebuilt');
  const checkout = await copyCheckout(base);
  const prefix = join(base, 'local', 'bin');

  await Deno.mkdir(join(checkout, 'dist'), { recursive: true });
  await Deno.writeTextFile(join(checkout, 'dist', 'ace'), `#!/bin/sh\n# ${MARKER}\n`);
  await Deno.chmod(join(checkout, 'dist', 'ace'), 0o755);

  const result = await install(checkout, [], { ACE_INSTALL_PREFIX: prefix, PATH: '/bin:/usr/bin' });

  assertEquals(result.code, 0, result.output);
  assertStringIncludes(result.output, 'deno not found (needed only to build Ace');
  assertStringIncludes(result.output, 'https://deno.com');
  assertStringIncludes(result.output, 'using existing dist/ace');
  assertEquals(
    await Deno.readFile(join(prefix, 'ace')),
    await Deno.readFile(join(checkout, 'dist', 'ace')),
  );

  await Deno.remove(base, { recursive: true });
});

// A fake deno that prints a version and, for `task compile`, writes a stub dist/ace.
async function fakeDeno(base: string, version: string): Promise<string> {
  const path = join(base, 'fake-deno');

  const script = [
    '#!/bin/sh',
    `case "$1" in --version) echo "deno ${version} (stable, release, fake)"; exit 0 ;; esac`,
    `mkdir -p dist && printf '#!/bin/sh\\n# ${MARKER}\\n' > dist/ace && chmod +x dist/ace`,
    '',
  ].join('\n');

  await Deno.writeTextFile(path, script);
  await Deno.chmod(path, 0o755);

  return path;
}

Deno.test('[installer] any Deno version is accepted, newer ones too', async () => {
  const base = await fresh('any-version');

  try {
    for (const version of ['2.9.0', '3.0.0', '1.46.3']) {
      const checkout = await copyCheckout(join(base, version));
      const prefix = join(base, version, 'local', 'bin');

      const result = await install(checkout, [], {
        ACE_INSTALL_PREFIX: prefix,
        ACE_DENO: await fakeDeno(join(base, version), version),
      });

      assertEquals(result.code, 0, result.output);
      assertStringIncludes(result.output, `deno found (${version})`);
      assert(!result.output.includes('unsupported'), result.output);
      assertStringIncludes(result.output, 'compiling');
      assert((await Deno.lstat(join(prefix, 'ace'))).isFile);
    }
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

// A fake docker that answers `--version` and, when asked, `compose version`.
async function fakeDocker(dir: string, compose: boolean): Promise<void> {
  await Deno.mkdir(dir, { recursive: true });

  const composeLine = compose
    ? 'echo "Docker Compose version v2.29.1"; exit 0'
    : 'echo "docker: unknown command: docker compose" >&2; exit 1';

  await Deno.writeTextFile(
    join(dir, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  --version) echo "Docker version 27.0.3, build 7d4bcd8"; exit 0 ;;',
      `  compose) ${composeLine} ;;`,
      '  *) sleep 600 ;;',
      'esac',
      '',
    ].join('\n'),
  );

  await Deno.chmod(join(dir, 'docker'), 0o755);
}

// The system tools the installer starts, linked into a folder of their own: as the whole PATH it
// shows neither Docker nor Deno, whatever the machine keeps next to those tools.
async function systemTools(dir: string): Promise<string> {
  await Deno.mkdir(dir, { recursive: true });

  const tools = [
    'basename',
    'cp',
    'dirname',
    'grep',
    'head',
    'mkdir',
    'mv',
    'readlink',
    'rm',
    'sed',
  ];

  for (const tool of tools) {
    const inBin = await Deno.stat(`/bin/${tool}`).catch(() => null);

    await symlink(inBin ? `/bin/${tool}` : `/usr/bin/${tool}`, join(dir, tool));
  }

  return dir;
}

Deno.test(
  '[installer] reports docker and deno availability and never fails over docker',
  async () => {
    const base = await fresh('status');
    const checkout = await copyCheckout(base);
    const prefix = join(base, 'local', 'bin');
    const bin = join(base, 'bin');

    await Deno.mkdir(join(checkout, 'dist'), { recursive: true });
    await Deno.writeTextFile(join(checkout, 'dist', 'ace'), `#!/bin/sh\n# ${MARKER}\n`);
    await Deno.chmod(join(checkout, 'dist', 'ace'), 0o755);

    try {
      const missingDocker = await install(checkout, [], {
        ACE_INSTALL_PREFIX: prefix,
        PATH: await systemTools(join(base, 'system tools')),
      });

      assertEquals(missingDocker.code, 0, missingDocker.output);
      assertStringIncludes(missingDocker.output, 'docker not found (required to run stacks');
      assertStringIncludes(missingDocker.output, 'https://docs.docker.com/get-docker/');
      assertStringIncludes(missingDocker.output, 'deno not found');
      assert(
        !missingDocker.output.includes('WARNING') ||
          missingDocker.output.includes('is not on PATH'),
      );

      await fakeDocker(bin, true);

      const withDocker = await install(checkout, [], {
        ACE_INSTALL_PREFIX: prefix,
        PATH: `${bin}:${DENO_BIN_DIR}:/bin:/usr/bin`,
      });

      assertEquals(withDocker.code, 0, withDocker.output);
      assertStringIncludes(withDocker.output, 'docker found (27.0.3)');
      assertStringIncludes(withDocker.output, 'deno found (');
      assert(!withDocker.output.includes('compose plugin'), withDocker.output);
      assert(!withDocker.output.includes('docker not found'), withDocker.output);

      // Docker without the Compose plugin: still installs, and says what is missing.
      await fakeDocker(bin, false);

      const noCompose = await install(checkout, [], {
        ACE_INSTALL_PREFIX: prefix,
        PATH: `${bin}:/bin:/usr/bin`,
      });

      assertEquals(noCompose.code, 0, noCompose.output);
      assertStringIncludes(noCompose.output, 'docker found (27.0.3)');
      assertStringIncludes(
        noCompose.output,
        'docker compose plugin not found (needed to run stacks',
      );
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  },
);

Deno.test('[installer] a relative destination fails with exit 1', async () => {
  const base = await fresh('relative-prefix');
  const checkout = await copyCheckout(base);

  const result = await install(checkout, ['--prefix', 'relative/bin'], {});

  assertEquals(result.code, 1);
  assertStringIncludes(result.output, 'must be an absolute path');

  await Deno.remove(base, { recursive: true });
});

// ── From a release: what `curl … | sh` runs ───────────────────────────────────

// The name a release gives the executable of the system the tests run on.
const ASSET = `ace-${Deno.build.os}-${Deno.build.arch}.tar.gz`;

async function sha256(path: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await Deno.readFile(path));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// A release folder as GitHub serves one: the packed executable and the checksums of the release.
async function publish(folder: string, executable: string, checksum?: string): Promise<void> {
  await Deno.mkdir(folder, { recursive: true });
  await Deno.writeTextFile(join(folder, 'ace'), executable, { mode: 0o755 });

  const tar = await sh(
    ['-c', 'tar -czf "$1" -C "$2" ace && rm "$2/ace"', 'tar', ASSET, folder],
    {
      PATH: '/bin:/usr/bin',
    },
    folder,
  );

  assertEquals(tar.code, 0, tar.output);

  await Deno.writeTextFile(
    join(folder, 'SHA256SUMS'),
    `${'0'.repeat(64)}  ace-other-system.tar.gz\n${checksum ?? (await sha256(join(folder, ASSET)))}  ${ASSET}\n`,
  );
}

// Runs the installer as a pipe to sh does: read from standard input, in a folder that is no
// checkout, with only the system tools on PATH.
function installFromRelease(base: string, args: string[], env: Record<string, string>) {
  return sh(
    ['-c', 'sh -s -- "$@" < "$0"', join(PROJECT, 'install'), ...args],
    { HOME: join(base, 'home'), PATH: '/bin:/usr/bin', TMPDIR: base, ...env },
    base,
  );
}

async function temporaryFolders(base: string): Promise<string[]> {
  const names: string[] = [];

  for await (const { name } of Deno.readDir(base)) {
    if (name.startsWith('ace-install.')) {
      names.push(name);
    }
  }

  return names;
}

Deno.test(
  '[installer] from a release installs the executable of this system, latest or the version asked',
  async () => {
    const base = await fresh('release');
    const releases = join(base, 'releases');
    const latest = `#!/bin/sh\n# ${MARKER}\necho ace 9.9.9\n`;
    const older = `#!/bin/sh\n# ${MARKER}\necho ace 9.9.8\n`;
    const prefix = join(base, 'local', 'bin');
    const env = { ACE_RELEASE_URL: `file://${releases}`, ACE_INSTALL_PREFIX: prefix };

    await publish(join(releases, 'latest', 'download'), latest);
    await publish(join(releases, 'download', 'v9.9.8'), older);

    const first = await installFromRelease(base, [], env);

    assertEquals(first.code, 0, first.output);
    assertStringIncludes(first.output, `downloading file://${releases}/latest/download/${ASSET}`);
    assertStringIncludes(first.output, `ace install: installed ${prefix}/ace`);
    assertEquals(await Deno.readTextFile(join(prefix, 'ace')), latest);
    assertEquals((await runInstalled(join(prefix, 'ace'), [], base)).output, 'ace 9.9.9\n');

    // Run again with a version: the executable Ace installed is replaced by that release's.
    const second = await installFromRelease(base, [], { ...env, ACE_VERSION: 'v9.9.8' });

    assertEquals(second.code, 0, second.output);
    assertStringIncludes(second.output, `downloading file://${releases}/download/v9.9.8/${ASSET}`);
    assertEquals(await Deno.readTextFile(join(prefix, 'ace')), older);
    assertEquals(await temporaryFolders(base), []);

    await Deno.remove(base, { recursive: true });
  },
);

Deno.test(
  '[installer] from a release installs nothing when the download does not match its checksum',
  async () => {
    const base = await fresh('release-checksum');
    const releases = join(base, 'releases');
    const prefix = join(base, 'local', 'bin');

    await publish(
      join(releases, 'latest', 'download'),
      '#!/bin/sh\necho tampered\n',
      'f'.repeat(64),
    );

    const result = await installFromRelease(base, ['--prefix', prefix], {
      ACE_RELEASE_URL: `file://${releases}`,
    });

    assertEquals(result.code, 1, result.output);

    assertStringIncludes(
      result.output,
      `ace install: ${ASSET} does not match the release's checksum; nothing was installed`,
    );

    assert(await missing(join(prefix, 'ace')), 'nothing was installed');
    assertEquals(await temporaryFolders(base), []);

    await Deno.remove(base, { recursive: true });
  },
);

Deno.test(
  '[installer] from a release fails with exit 1 when the release cannot be downloaded',
  async () => {
    const base = await fresh('release-missing');
    const prefix = join(base, 'local', 'bin');

    const result = await installFromRelease(base, ['--prefix', prefix], {
      ACE_RELEASE_URL: `file://${join(base, 'nowhere')}`,
      ACE_VERSION: 'v0.0.0',
    });

    assertEquals(result.code, 1, result.output);
    assertStringIncludes(
      result.output,
      'the download failed; check the version (ACE_VERSION=v0.0.0)',
    );

    assert(await missing(join(prefix, 'ace')), 'nothing was installed');
    assertEquals(await temporaryFolders(base), []);

    await Deno.remove(base, { recursive: true });
  },
);

Deno.test(
  '[installer] from a release says so when no executable is published for the system',
  async () => {
    const base = await fresh('release-system');
    const bin = join(base, 'bin');

    await Deno.mkdir(bin, { recursive: true });
    await Deno.writeTextFile(join(bin, 'uname'), '#!/bin/sh\necho Plan9\n', { mode: 0o755 });

    const result = await installFromRelease(base, ['--prefix', join(base, 'local', 'bin')], {
      PATH: `${bin}:/bin:/usr/bin`,
      ACE_RELEASE_URL: `file://${join(base, 'nowhere')}`,
    });

    assertEquals(result.code, 1, result.output);
    assertStringIncludes(result.output, 'ace install: no executable is published for Plan9 Plan9');
    assertStringIncludes(result.output, 'build it from a checkout instead');

    await Deno.remove(base, { recursive: true });
  },
);

Deno.test(
  '[installer] from a release refuses a file that is not Ace before it downloads, and --build',
  async () => {
    const base = await fresh('release-conflict');
    const prefix = join(base, 'local', 'bin');
    const target = join(prefix, 'ace');
    const env = { ACE_RELEASE_URL: `file://${join(base, 'nowhere')}` };

    await Deno.mkdir(prefix, { recursive: true });
    await Deno.writeTextFile(target, '#!/bin/sh\necho another tool called ace\n');

    const conflict = await installFromRelease(base, ['--prefix', prefix], env);

    assertEquals(conflict.code, 2, conflict.output);
    assertStringIncludes(conflict.output, 'already exists and is not Ace');
    assertEquals(conflict.output.includes('downloading'), false);
    assertEquals(await Deno.readTextFile(target), '#!/bin/sh\necho another tool called ace\n');

    const build = await installFromRelease(base, ['--build'], env);

    assertEquals(build.code, 1, build.output);
    assertStringIncludes(build.output, '--build needs a checkout of Ace');

    await Deno.remove(base, { recursive: true });
  },
);
