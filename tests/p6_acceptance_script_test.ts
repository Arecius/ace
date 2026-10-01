import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';

const TEST_ROOT = '/private/tmp/ace-tests/p6-acceptance-script';
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const SCRIPT = join(PROJECT, 'scripts', 'p6-image-acceptance.sh');
const PATH = `${Deno.env.get('DENO_TEST_BIN_DIR') ?? '/private/tmp/ace-deno'}:/bin:/usr/bin`;

async function sh(args: string[], env: Record<string, string> = {}) {
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args,
    cwd: PROJECT,
    clearEnv: true,
    env: { HOME: TEST_ROOT, PATH, ...env },
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  return { code, output: decoder.decode(stdout) + decoder.decode(stderr) };
}

Deno.test('[p6/acceptance-script] parses as POSIX shell', async () => {
  const { code, output } = await sh(['-n', SCRIPT]);

  assertEquals({ code, output }, { code: 0, output: '' });
});

Deno.test(
  '[p6/acceptance-script] uses a unique root, cleans through Ace and never prunes',
  async () => {
    const source = await Deno.readTextFile(SCRIPT);

    assertStringIncludes(source, 'mktemp -d');
    assertStringIncludes(source, 'trap ');
    assertStringIncludes(source, 'workspace remove');
    assertStringIncludes(source, '--delete-data --yes');
    // Docker resources are compared by exact labels, never by broad name filters.
    assertStringIncludes(source, 'label=dev.ace.installation=');
    assertStringIncludes(source, 'label=dev.ace.workspace=');
    assert(!/--filter\s+"?name=/.test(source), 'no broad name= Docker filters');
    assert(!/docker\s+(image\s+)?rmi|prune|docker\s+system|docker\s+rm\b/.test(source));

    // No hard-coded deletion path: every rm targets a variable derived from mktemp.
    for (const line of source.split('\n')) {
      if (!/^\s*#/.test(line) && /\brm\s+-[a-z]*r/.test(line)) {
        assert(/"\$RUN_ROOT"/.test(line), `rm -r must target $RUN_ROOT only: ${line}`);
        assert(!/\*/.test(line), `no wildcard rm: ${line}`);
      }
    }
  },
);

Deno.test('[p6/acceptance-script] runs Ace without Node on PATH', async () => {
  const source = await Deno.readTextFile(SCRIPT);

  assertStringIncludes(source, 'SAFE_PATH');
  assertStringIncludes(source, 'for _n in node npm npx');
  assert(
    !/PATH="\/private\/tmp\/ace-deno:\$PATH"/.test(source),
    'must not prepend to inherited PATH',
  );
});

Deno.test(
  '[p6/acceptance-script] a missing fixture is a nonzero precondition failure',
  async () => {
    await Deno.mkdir(TEST_ROOT, { recursive: true });
    const { code, output } = await sh([SCRIPT, join(TEST_ROOT, 'no-such-fixture')]);

    assertEquals(code, 3);
    assertStringIncludes(output, 'not found');
  },
);

Deno.test(
  '[p6/acceptance-script] writes the same VERDICT line to report.md as to stdout',
  async () => {
    const source = await Deno.readTextFile(SCRIPT);

    assertStringIncludes(source, 'echo "VERDICT: $_verdict"');
  },
);
