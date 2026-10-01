import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';

// Design §21.4 is proven live by scripts/p6-concurrency-acceptance.sh (it needs Docker, which
// `deno task test` does not grant). These tests pin the harness properties whose absence made the
// earlier local attempt invalid: one shared registry, an explicit barrier, explicit
// ACE_STATE_DIR/ACE_WRITE_ROOTS and a project-directory cwd on every process, exact-label Docker access, no prune.

const TEST_ROOT = '/private/tmp/ace-tests/p6-concurrency-script';
const PROJECT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const SCRIPT = join(PROJECT, 'scripts', 'p6-concurrency-acceptance.sh');

const source = await Deno.readTextFile(SCRIPT);
const lines = source.split('\n').filter((line) => !/^\s*#/.test(line));

async function sh(args: string[], env: Record<string, string>) {
  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args,
    cwd: PROJECT,
    clearEnv: true,
    env,
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  return { code, output: decoder.decode(stdout) + decoder.decode(stderr) };
}

Deno.test('[p6/concurrency-script] parses as POSIX shell', async () => {
  const { code, output } = await sh(['-n', SCRIPT], { PATH: '/bin:/usr/bin' });

  assertEquals({ code, output }, { code: 0, output: '' });
});

Deno.test('[p6/concurrency-script] every Ace process shares one state directory', () => {
  const assignments = lines.filter((line) => /ACE_STATE_DIR=/.test(line));

  assert(assignments.length >= 3, 'run_ace and both race processes set ACE_STATE_DIR');

  for (const line of assignments) {
    assertStringIncludes(line, 'ACE_STATE_DIR="$STATE"');
  }

  assert(!/STATE_[12]|STATE_A|STATE_B/.test(lines.join('\n')), 'no second registry');
});

Deno.test('[p6/concurrency-script] every Ace process runs from its project directory', () => {
  const spawns = lines.filter((line) => /env PATH=.*ACE_STATE_DIR=/.test(line));

  assertEquals(spawns.length, 3);

  for (const line of spawns) {
    assertStringIncludes(line, 'ACE_WRITE_ROOTS="$WRITE_ROOTS"');
  }

  assertStringIncludes(source, 'WRITE_ROOTS="$WS_ROOT:$PRIMARY/backend/.git');

  // The project comes from the cwd of each spawn; the scripts pass no selector (next test).
  const aceCommands = lines.filter((line) => /bin\/ace/.test(line));

  assertEquals(aceCommands.length, 3);

  // Each spawn changes into the project directory first (barrier processes cd before exec).
  assertEquals(lines.filter((line) => /\bcd "\$_pr"/.test(line)).length, 3);
});

// Built from parts so this file never spells the removed selectors itself.
const flagPattern = new RegExp(`${['-', '-', 'project'].join('')}(?![-\\w])`);
const variablePattern = new RegExp(`ACE_${['PROJECT', 'WORKSPACE'].join('|')}(?![_\\w])`);

Deno.test('[p6/acceptance-scripts] no script targets a project by flag or environment', () => {
  for (const name of ['concurrency', 'database', 'git', 'image', 'multi']) {
    const text = Deno.readTextFileSync(join(PROJECT, 'scripts', `p6-${name}-acceptance.sh`));

    const code = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');

    assert(!flagPattern.test(code), `${name}: passes a project selector flag`);
    assert(!variablePattern.test(code), `${name}: sets a project/workspace selector variable`);
    assert(/cd "[^"]+"/.test(code), `${name}: Ace is not run from a project directory`);
  }
});

Deno.test('[p6/concurrency-script] the two race processes start together at one barrier', () => {
  const start = source.indexOf('\nrace() {');
  const body = source.slice(start, source.indexOf('\n# First "started"', start));

  assertEquals(
    body.match(/while \[ ! -e "\$_go" \]/g)?.length,
    2,
    'both processes poll the barrier',
  );

  assertEquals(
    body.match(/^ {2}\) &$/gm)?.length,
    3,
    'A, B and the watchdog are spawned concurrently',
  );

  assert(body.indexOf(': > "$_go"') > body.lastIndexOf('_pb=$!'), 'released after both exist');
  assert(
    body.indexOf('wait "$_pa"') > body.indexOf(': > "$_go"'),
    'no sequential await before release',
  );

  // Regression: the watchdog once stopped when A exited and killed a still-running B.
  assertStringIncludes(body, 'kill -0 "$_pa" 2>/dev/null || kill -0 "$_pb" 2>/dev/null');
});

Deno.test(
  '[p6/concurrency-script] overlap of the racing processes is asserted, not assumed',
  () => {
    assertStringIncludes(source, 'process lifetimes overlapped');
    assertStringIncludes(source, 't_start()');
  },
);

Deno.test('[p6/concurrency-script] uses a unique root and cleans only through Ace', () => {
  assertStringIncludes(source, 'mktemp -d');
  assertStringIncludes(source, 'trap finish EXIT');
  assertStringIncludes(source, 'workspace remove');
  assertStringIncludes(source, '--delete-data --yes');
  assertStringIncludes(source, 'label=dev.ace.installation=');
  assertStringIncludes(source, 'label=dev.ace.workspace=');

  for (const line of lines) {
    if (/\brm\s+-[a-z]*r/.test(line)) {
      assert(/"\$RUN_ROOT"/.test(line) && !/\*/.test(line), `rm -r must target $RUN_ROOT: ${line}`);
    }
  }
});

Deno.test(
  '[p6/concurrency-script] no prune, no rmi, no name filters, only exact-id removals',
  () => {
    const text = lines.join('\n');

    assert(!/prune|docker\s+(image\s+)?rmi|docker\s+system/.test(text));
    assert(!/--filter\s+"?name=/.test(text), 'no broad name= Docker filters');

    for (const removal of lines.filter((entry) => /docker (rm|volume rm)\b/.test(entry))) {
      assert(
        /"\$(HOLDER|FOREIGN_C|FOREIGN_V)"/.test(removal),
        `docker removal by exact id only: ${removal}`,
      );
    }
  },
);

Deno.test('[p6/concurrency-script] crash windows use real SIGKILL shims, not adapter fakes', () => {
  assertStringIncludes(source, 'kill -9 \\"\\$PPID\\"');
  assertStringIncludes(source, '(exit 137)');

  assertStringIncludes(source, 'crash_git C4 ');
  assertStringIncludes(source, 'crash_git C5 ');
  assertStringIncludes(source, 'CRIT=C6');
  assertStringIncludes(source, 'recover --workspace "$_n" --json');
  assertStringIncludes(source, '--rollback');
  assertStringIncludes(source, '--resume');
});

Deno.test(
  '[p6/concurrency-script] the report is criterion by criterion with a VERDICT line',
  () => {
    for (const id of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']) {
      assertStringIncludes(source, `criterion_row ${id} `);
    }

    assertStringIncludes(source, 'echo "VERDICT: $_verdict"');
    assertStringIncludes(source, 'sequence completed=');
  },
);

Deno.test('[p6/concurrency-script] a missing tool is a precondition failure (exit 3)', async () => {
  const bin = join(TEST_ROOT, 'dirname-only-path');

  await Deno.mkdir(bin, { recursive: true });
  await Deno.remove(join(bin, 'dirname')).catch(() => undefined);
  await new Deno.Command('/bin/ln', {
    args: ['-s', '/usr/bin/dirname', join(bin, 'dirname')],
  }).output();

  const { code, output } = await sh([SCRIPT], { PATH: bin });

  assertEquals(code, 3);
  assertStringIncludes(output, "FATAL: required tool 'deno' not found in PATH");
});
