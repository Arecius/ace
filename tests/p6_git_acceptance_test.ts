import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';

const TEST_ROOT = '/private/tmp/ace-tests/p6-git-acceptance';
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

// ── Helpers ───────────────────────────────────────────────────────────────
const PATH = `${Deno.env.get('DENO_TEST_BIN_DIR') ?? '/private/tmp/ace-deno'}:/bin:/usr/bin`;

async function sh(
  args: string[],
  env: Record<string, string> = {},
): Promise<{
  code: number;
  output: string;
}> {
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

// ── §21.3 Git and branch isolation acceptance tests ───────────────────────

Deno.test('[p6/git-acceptance] parses as POSIX shell', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
  const { code, output } = await sh(['-n', SCRIPT]);

  assertEquals({ code, output }, { code: 0, output: '' });
});

Deno.test(
  '[p6/git-acceptance] uses a unique root, cleans through Ace and never prunes',
  async () => {
    const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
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

Deno.test('[p6/git-acceptance] runs Ace without Node on PATH', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
  const source = await Deno.readTextFile(SCRIPT);

  assertStringIncludes(source, 'SAFE_PATH');
  assertStringIncludes(source, 'for _n in node npm npx nodejs');
  assert(
    !/PATH="\/private\/tmp\/ace-deno:\$PATH"/.test(source),
    'must not prepend to inherited PATH',
  );
});

Deno.test('[p6/git-acceptance] a missing fixture is a nonzero precondition failure', async () => {
  await Deno.mkdir(TEST_ROOT, { recursive: true });
  const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
  const { code, output } = await sh([SCRIPT, join(TEST_ROOT, 'no-such-fixture')]);

  assertEquals(code, 3);
  assertStringIncludes(output, 'not found');
});

Deno.test(
  '[p6/git-acceptance] writes the same VERDICT line to report.md as to stdout',
  async () => {
    const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
    const source = await Deno.readTextFile(SCRIPT);

    assertStringIncludes(source, 'echo "VERDICT: $_verdict"');
  },
);

// ── §21.3 Multi-repository acceptance tests ───────────────────────────────

Deno.test('[p6/multi-acceptance] parses as POSIX shell', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
  const { code, output } = await sh(['-n', SCRIPT]);

  assertEquals({ code, output }, { code: 0, output: '' });
});

Deno.test(
  '[p6/multi-acceptance] uses a unique root, cleans through Ace and never prunes',
  async () => {
    const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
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

Deno.test('[p6/multi-acceptance] runs Ace without Node on PATH', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
  const source = await Deno.readTextFile(SCRIPT);

  assertStringIncludes(source, 'SAFE_PATH');
  assertStringIncludes(source, 'for _n in node npm npx nodejs');
  assert(
    !/PATH="\/private\/tmp\/ace-deno:\$PATH"/.test(source),
    'must not prepend to inherited PATH',
  );
});

Deno.test('[p6/multi-acceptance] a missing fixture is a nonzero precondition failure', async () => {
  await Deno.mkdir(TEST_ROOT, { recursive: true });
  const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
  const { code, output } = await sh([SCRIPT, join(TEST_ROOT, 'no-such-fixture')]);

  assertEquals(code, 3);
  assertStringIncludes(output, 'not found');
});

Deno.test(
  '[p6/multi-acceptance] writes the same VERDICT line to report.md as to stdout',
  async () => {
    const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
    const source = await Deno.readTextFile(SCRIPT);

    assertStringIncludes(source, 'echo "VERDICT: $_verdict"');
  },
);

// ── §21.3 Content assertions for Git isolation sequence ───────────────────

Deno.test('[p6/git-acceptance] contains all §21.3 acceptance criteria', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-git-acceptance.sh');
  const source = await Deno.readTextFile(SCRIPT);

  // Each workspace gets exactly one worktree (not three)
  assertStringIncludes(source, 'worktrees_at');
  assertStringIncludes(source, 'worktree list --porcelain');

  // Server starts in both, returns ace-fixture-v1
  assertStringIncludes(source, 'ace-fixture-v1');

  // Red-only edit to message.ts
  assertStringIncludes(source, 'message.ts');
  assertStringIncludes(source, 'red-only');

  // Primary checkout unchanged
  assertStringIncludes(source, 'primary checkout');

  // Worker-only builds server image without creating server container
  assertStringIncludes(source, 'worker-only');
  assertStringIncludes(source, 'server container count is 0');

  // Test in blue passes, test in red fails
  assertStringIncludes(source, 'test-blue');
  assertStringIncludes(source, 'test-red');

  // Dirty removal blocked with persistent resources retained
  assertStringIncludes(source, 'remove-dirty-red');

  // Explicit discard preserves primary repository and branch history
  assertStringIncludes(source, '--discard-source');
  assertStringIncludes(source, 'main branch still exists');
});

Deno.test('[p6/multi-acceptance] contains all §21.3 multi-repo criteria', async () => {
  const SCRIPT = join(PROJECT, 'scripts', 'p6-multi-acceptance.sh');
  const source = await Deno.readTextFile(SCRIPT);

  // Exact filesystem paths and branch names
  assertStringIncludes(source, 'worktree path');
  assertStringIncludes(source, 'branch (Ace)');

  // Server-only workspace: backend + definition worktrees, no frontend
  assertStringIncludes(source, 'backend');
  assertStringIncludes(source, 'frontend');

  // Untracked user file protection
  assertStringIncludes(source, 'untracked');
  assertStringIncludes(source, '.user-sentinel');

  // Rollback after failure — only operation's worktrees removed
  assertStringIncludes(source, 'recover --workspace s2 --rollback');
  assertStringIncludes(source, 'workspace_dirty');

  // Preexisting directory not touched
  assertStringIncludes(source, 'preexisting directory untouched');
});

// ── Regressions from the invalid placeholder PASS and the register exit 127 ─

for (const name of ['git', 'multi']) {
  const SCRIPT = join(PROJECT, 'scripts', `p6-${name}-acceptance.sh`);

  Deno.test(
    `[p6/${name}-acceptance] creates the Ace tool directory before linking tools`,
    async () => {
      const source = await Deno.readTextFile(SCRIPT);

      // Without this directory `ln -s` fails silently and Ace exits 127 ("'deno' not found").
      assert(/mkdir -p [^\n]*"\$RUN_ROOT\/bin"/.test(source), 'mkdir -p "$RUN_ROOT/bin" missing');
      assertStringIncludes(source, 'PATH="$SAFE_PATH" command -v deno');
    },
  );

  Deno.test(`[p6/${name}-acceptance] never reports PASS without executed assertions`, async () => {
    const source = await Deno.readTextFile(SCRIPT);

    assertStringIncludes(source, '[ "$_pass" -gt 0 ]');
    assertStringIncludes(source, '[ "$FINISHED" = 2 ]');
  });

  Deno.test(
    `[p6/${name}-acceptance] works on disposable Git copies and grants their .git`,
    async () => {
      const source = await Deno.readTextFile(SCRIPT);

      assertStringIncludes(source, 'init -q -b main');
      assert(!/git -C "\$FIXTURE"/.test(source), 'must never run Git in the checked-in fixture');
      // Ace itself writes the primary repository's .git (worktree config); that is a write root.
      assert(/WRITE_ROOTS="[^"]*\.git/.test(source), 'primary .git must be a write root');
    },
  );

  Deno.test(`[p6/${name}-acceptance] committed report is never a placeholder`, async () => {
    const path = join(PROJECT, 'evidence', 'p6', 'acceptance', name, 'report.md');
    let report = '';

    try {
      report = await Deno.readTextFile(path);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }

      return;
    }

    assert(!report.includes('p6-placeholder'), 'placeholder run id');
    assert(!report.includes('script was not executed'), 'placeholder command log');
    assert(!/VERDICT: PASS/.test(report) || !/ 0 assertions passed/.test(report), 'PASS with 0');
  });
}
