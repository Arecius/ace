import { join } from '@std/path';

// Where the tests may write, and the folder holding only the deno executable for tests that
// build their own PATH. scripts/test.sh (`deno task test`) creates both under the system temp
// folder, resolved through links (macOS /tmp is /private/tmp) so they compare equal to real
// paths, and grants Deno write access to the test root alone.
function required(name: string): string {
  const value = Deno.env.get(name);

  if (!value) {
    throw new Error(`${name} is not set; run the tests with deno task test`);
  }

  return value;
}

export const testRoot = required('ACE_TEST_ROOT');

export const denoBinDir = required('DENO_TEST_BIN_DIR');

// `deno test --parallel` runs every test file in a worker of one process, and the environment
// belongs to the process: a variable one file sets (ACE_SLOTS_DIR, TMPDIR, HOME, PATH) is read by
// the tests of every other file running at that moment. So each file gets an environment of its
// own: what it sets or deletes stays in its worker, and everything else reads the process's. The
// three things that read the process environment without going through `Deno.env` follow it:
// a child process that inherits the environment, and a temporary folder or file with no `dir`.
const shared = Deno.env;
const own = new Map<string, string | undefined>();

const ownEnv: Deno.Env = {
  get: (key) => (own.has(key) ? own.get(key) : shared.get(key)),
  set: (key, value) => {
    own.set(key, value);
  },
  delete: (key) => {
    own.set(key, undefined);
  },
  has: (key) => ownEnv.get(key) !== undefined,
  toObject: () => {
    const all = shared.toObject();

    for (const [key, value] of own) {
      if (value === undefined) {
        delete all[key];
      } else {
        all[key] = value;
      }
    }

    return all;
  },
};

const SharedCommand = Deno.Command;

class OwnCommand extends SharedCommand {
  constructor(command: string | URL, options: Deno.CommandOptions = {}) {
    super(
      command,
      options.clearEnv
        ? options
        : { ...options, clearEnv: true, env: { ...ownEnv.toObject(), ...options.env } },
    );
  }
}

function inOwnTemp<Made>(make: (options?: Deno.MakeTempOptions) => Made) {
  return (options?: Deno.MakeTempOptions): Made =>
    make(options?.dir ? options : { ...options, dir: ownEnv.get('TMPDIR') });
}

// `Deno.symlink` needs write access to every path, which the tests do not have; `ln` needs only
// permission to run. It still writes nowhere but the test root.
async function symlinkInTestRoot(target: string | URL, path: string | URL): Promise<void> {
  if (!String(path).startsWith(`${testRoot}/`)) {
    throw new Error(`a test may not link outside the test root: ${path}`);
  }

  const { success, stderr } = await new OwnCommand('/bin/ln', {
    args: ['-s', String(target), String(path)],
    stderr: 'piped',
  }).output();

  if (!success) {
    throw new Error(new TextDecoder().decode(stderr));
  }
}

Object.defineProperties(Deno, {
  symlink: { value: symlinkInTestRoot, writable: true },
  env: { value: ownEnv },
  Command: { value: OwnCommand },
  makeTempDir: { value: inOwnTemp(Deno.makeTempDir) },
  makeTempDirSync: { value: inOwnTemp(Deno.makeTempDirSync) },
  makeTempFile: { value: inOwnTemp(Deno.makeTempFile) },
  makeTempFileSync: { value: inOwnTemp(Deno.makeTempFileSync) },
});

// The slot pool, the run owner records and the run admission lock are one per machine in
// production. Here they are one per test file, in a folder named after the file, so a run of
// another file never holds this file's slots or shows up as its live run. The name is short:
// owner sockets live in it and a socket path holds 103 bytes on macOS.
const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(Deno.mainModule));

const fileKey = Array.from(new Uint8Array(digest).slice(0, 4), (byte) =>
  byte.toString(16).padStart(2, '0'),
).join('');

export const slotsDir = join(testRoot, `s-${fileKey}`);

// What an earlier run of this file left there (the sockets and records of runs it ended on
// purpose with things to recover) is not this run's: a test would find them as runs of its own.
try {
  Deno.removeSync(slotsDir, { recursive: true });
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) {
    throw error;
  }
}

// The shared proxy's lock and files are one per user in production, and a lock waits for as long as
// it is held: here they are one per test file too.
export const proxyDir = join(testRoot, `p-${fileKey}`);

// Every task holds an owner socket, including plain runs and startup tasks. Keep both the parent
// runtime and its subprocesses within the test runner's write grant, and never in a developer's
// real slot pool or temporary folder.
Deno.env.set('TMPDIR', testRoot);
Deno.env.set('ACE_SLOTS_DIR', slotsDir);
Deno.env.set('ACE_PROXY_DIR', proxyDir);
// Linux's runtime folder is where Ace would otherwise keep both for the user.
Deno.env.delete('XDG_RUNTIME_DIR');

// The same folders for a command started with a cleared environment, which would otherwise use the
// machine's own.
export const ownFolders = (): Record<string, string> => ({
  TMPDIR: testRoot,
  ACE_SLOTS_DIR: slotsDir,
  ACE_PROXY_DIR: proxyDir,
});
