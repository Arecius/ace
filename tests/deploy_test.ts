import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { type Envelope, renderEnvelope } from '@/cli/output.ts';
import { resolveRef } from '@/deploys/checks.ts';
import { appendLine } from '@/deploys/record.ts';
import { loadEnvironmentFiles } from '@/environment/precedence.ts';
import { createGit } from '@/infrastructure/git.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/validation.ts';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { createProject, envelope, git, runAce, testRoot } from './helpers/derived-project.ts';

const sentinel = 'sentinel-value-must-stay-hidden';
const { signal } = new AbortController();

const delay = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

// The commands under test touch no Docker: anything but Git and the script is a test failure.
const runner = createProcessRunner({ sink: { write: () => Promise.resolve() } });

type Output = { stdout: string; stderr: string };

function captureRunner() {
  const output: Output = { stdout: '', stderr: '' };
  const decoder = new TextDecoder();

  return {
    output,
    runner: createProcessRunner({
      sink: {
        write: (bytes, source) => {
          output[source] += decoder.decode(bytes);

          return Promise.resolve();
        },
      },
    }),
  };
}

const manifest = [
  'deploy:',
  '  homelab:',
  '    script: scripts/deploy.sh',
  '    environmentFiles: [.env.deploy]',
  '  fails: { script: scripts/fails.sh }',
  '  slow: { script: scripts/slow.sh, timeoutSeconds: 1 }',
  '  plain: { argv: [sh, scripts/deploy.sh, fixed] }',
  '  absent: { script: scripts/absent.sh }',
  '  needs: { script: scripts/deploy.sh, environmentFiles: [.env.absent] }',
];

const deployScript = [
  '#!/bin/sh',
  'echo "own-script:one"',
  'echo "env=$ACE_DEPLOY_ENV ref=$ACE_DEPLOY_REF commit=$ACE_DEPLOY_COMMIT version=$ACE_DEPLOY_VERSION"',
  'echo "root=$ACE_PROJECT_ROOT cwd=$(pwd) args=$*"',
  'echo "secret=$DEPLOY_SECRET"',
  'echo "to stderr" >&2',
].join('\n');

async function executable(path: string, text: string): Promise<void> {
  await Deno.writeTextFile(path, `${text}\n`);
  await Deno.chmod(path, 0o755);
}

// A project with a bare `origin`, one pushed commit on `main` tagged v1.0, and an isolated state
// folder. Deno.env is set for the length of the test, because Ace reads the state folder from it.
async function deployProject(name: string) {
  const { base, project } = await createProject(name, manifest);
  const origin = join(base, 'origin.git');
  const state = join(base, 'state');

  await git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'remote', 'add', 'origin', origin);
  await Deno.mkdir(join(project, 'scripts'));
  await executable(join(project, 'scripts', 'deploy.sh'), deployScript);
  await executable(join(project, 'scripts', 'fails.sh'), '#!/bin/sh\necho failing\nexit 7');
  await executable(
    join(project, 'scripts', 'slow.sh'),
    '#!/bin/sh\necho "$$" > "$MARK"\nsleep 30 &\necho "$!" >> "$MARK"\nwait',
  );

  await Deno.writeTextFile(join(project, '.gitignore'), '.env.deploy\nignored.txt\n');
  await Deno.writeTextFile(join(project, '.env.deploy'), `DEPLOY_SECRET=${sentinel}\n`);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'one');
  await git(project, 'tag', 'v1.0');
  await git(project, 'push', '-q', 'origin', 'main', '--tags');

  return { base, project, origin, state };
}

async function withState<T>(state: string, body: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get('XDG_STATE_HOME');

  Deno.env.set('XDG_STATE_HOME', state);

  try {
    return await body();
  } finally {
    if (previous === undefined) {
      Deno.env.delete('XDG_STATE_HOME');
    } else {
      Deno.env.set('XDG_STATE_HOME', previous);
    }
  }
}

const deploy = (project: string, ...args: string[]) =>
  runAce({ args: ['deploy', ...args, '--json'], cwd: project, runner });

const errorsOf = (stdout: string) => envelope(stdout).result.errors;

async function recordLines(state: string): Promise<Record<string, unknown>[]> {
  const text = await Deno.readTextFile(join(state, 'ace', 'shop', 'deploys.jsonl'));

  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

async function worktreeCount(project: string): Promise<number> {
  return (await git(project, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

async function worktreesLeft(state: string): Promise<string[]> {
  try {
    return Array.from(Deno.readDirSync(join(state, 'ace', 'shop', 'worktrees')), (e) => e.name);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return [];
    }

    throw error;
  }
}

// ── the checks, in order ──────────────────────────────────────────────────

Deno.test('an unknown environment is refused before anything else', async () => {
  const { project, state } = await deployProject('deploy-unknown');

  await Deno.writeTextFile(join(project, 'dirty.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'nowhere', 'main'));

  assertEquals(refused.code, 2);
  assertEquals(errorsOf(refused.stdout), ['deploy_environment_unknown']);
});

Deno.test('a tracked change refuses the deploy and names the file', async () => {
  const { project, state } = await deployProject('deploy-dirty');

  await Deno.writeTextFile(join(project, '.gitignore'), 'changed\n.env.deploy\n');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_tree_dirty']);
  assertStringIncludes(refused.stdout, '.gitignore');
});

Deno.test('an untracked file refuses the deploy, an ignored one does not', async () => {
  const { project, state } = await deployProject('deploy-untracked');

  await Deno.writeTextFile(join(project, 'ignored.txt'), 'x');
  assertEquals((await withState(state, () => deploy(project, 'homelab', 'main'))).code, 0);

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_tree_dirty']);
});

Deno.test('a failed fetch refuses the deploy and keeps git words', async () => {
  const { project, base, state } = await deployProject('deploy-fetch');

  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_fetch_failed']);
  assertEquals(await recordLinesOrNone(state), null);
});

function recordLinesOrNone(state: string) {
  return recordLines(state).catch(() => null);
}

Deno.test('a fetch that fails is checked after the working tree', async () => {
  const { project, base, state } = await deployProject('deploy-fetch-order');

  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));
  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_tree_dirty']);
});

Deno.test('a ref that does not resolve is refused', async () => {
  const { project, state } = await deployProject('deploy-ref');
  const refused = await withState(state, () => deploy(project, 'homelab', 'no-such-ref'));

  assertEquals(errorsOf(refused.stdout), ['deploy_ref_unresolved']);
});

Deno.test('a ref that could be read as an option never reaches git', async () => {
  const { project } = await deployProject('deploy-flag');

  // The argument parser stops a leading dash first, so the check is asked directly.
  for (const ref of ['--upload-pack=x', '-x', '-', '']) {
    const resolved = await resolveRef({ git: createGit({ runner, signal }), root: project, ref });

    assertEquals(resolved, { commit: null, error: 'deploy_ref_invalid' }, ref);
  }
});

Deno.test('a version that reads as a number stays text', async () => {
  const { project, state } = await deployProject('deploy-number');

  await git(project, 'tag', '1.20');
  await git(project, 'push', '-q', 'origin', '--tags');

  const done = await withState(state, () => deploy(project, 'homelab', '1.20'));

  assertEquals(done.code, 0, done.stdout);

  const [{ ref }] = await withState(state, () => recordLines(state));

  assertEquals(ref, '1.20');
});

Deno.test('a commit that is on no origin branch is refused', async () => {
  const { project, state } = await deployProject('deploy-unpublished');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local only');

  const commit = await git(project, 'rev-parse', 'HEAD');
  const refused = await withState(state, () => deploy(project, 'homelab', commit));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);
});

Deno.test('a local tag on an unpublished commit is refused', async () => {
  const { project, state } = await deployProject('deploy-unpublished-tag');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local only');
  await git(project, 'tag', 'v9');

  const refused = await withState(state, () => deploy(project, 'homelab', 'v9'));

  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);
});

Deno.test('a branch that never reached origin is refused', async () => {
  const { project, state } = await deployProject('deploy-unpushed-branch');

  await git(project, 'branch', 'feature');

  const refused = await withState(state, () => deploy(project, 'homelab', 'feature'));

  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);
});

Deno.test('a local branch ahead of origin is refused', async () => {
  const { project, state } = await deployProject('deploy-ahead');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'ahead');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_branch_differs']);
});

Deno.test('a local branch behind origin is refused and origin is what was fetched', async () => {
  const { base, project, origin, state } = await deployProject('deploy-behind');
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'on origin');
  await git(other, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_branch_differs']);
});

Deno.test('a branch only on origin deploys origin/<branch>', async () => {
  const { base, project, origin, state } = await deployProject('deploy-remote-branch');
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'checkout', '-q', '-b', 'staging');
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'staging');
  await git(other, 'push', '-q', 'origin', 'staging');

  const done = await withState(state, () => deploy(project, 'homelab', 'staging'));

  assertEquals(done.code, 0, done.stdout);

  const [{ commit }] = await withState(state, () => recordLines(state));

  assertEquals(commit, await git(other, 'rev-parse', 'HEAD'));
});

Deno.test('a name that is both a tag and a branch is refused until it is spelled out', async () => {
  const { project, state } = await deployProject('deploy-ambiguous');

  await git(project, 'tag', 'main');

  const refused = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertEquals(refused.code, 3);
  assertStringIncludes(refused.stdout, 'deploy_ref_ambiguous');
  assertStringIncludes(refused.stdout, 'refs/tags/');
  assertStringIncludes(refused.stdout, 'origin/');

  assertEquals(
    (await withState(state, () => deploy(project, 'homelab', 'refs/tags/main'))).code,
    0,
  );

  assertEquals((await withState(state, () => deploy(project, 'homelab', 'origin/main'))).code, 0);
});

Deno.test('a script missing at the commit is refused, even when present now', async () => {
  const { project, state } = await deployProject('deploy-missing-script');

  await executable(join(project, 'scripts', 'absent.sh'), '#!/bin/sh\necho later');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'adds it');
  await git(project, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'absent', 'v1.0'));

  assertEquals(errorsOf(refused.stdout), ['deploy_script_missing:scripts/absent.sh']);
  assertEquals(await recordLinesOrNone(state), null);
  assertEquals(await worktreeCount(project), 1);
});

Deno.test('a script without the executable bit is refused', async () => {
  const { project, state } = await deployProject('deploy-mode');

  await Deno.chmod(join(project, 'scripts', 'deploy.sh'), 0o644);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'mode');
  await git(project, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_script_not_executable:scripts/deploy.sh']);
});

Deno.test('a missing environment file is refused by name', async () => {
  const { project, state } = await deployProject('deploy-missing-file');
  const refused = await withState(state, () => deploy(project, 'needs', 'main'));

  assertEquals(errorsOf(refused.stdout), ['deploy_environment_file_missing:.env.absent']);
  assertEquals(await recordLinesOrNone(state), null);
});

Deno.test('a malformed environment file is refused without its contents', async () => {
  const { project, state } = await deployProject('deploy-malformed');

  await Deno.writeTextFile(join(project, '.env.deploy'), `not an assignment ${sentinel}\n`);

  const refused = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(refused.stdout, 'deploy_environment_file_malformed:');
  assertStringIncludes(refused.stdout, '.env.deploy');
  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(refused.stderr.includes(sentinel), false);
});

Deno.test('LD_ and DYLD_ names are a clear refusal without their value', async () => {
  const { project, state } = await deployProject('deploy-loader');

  await Deno.writeTextFile(join(project, '.env.deploy'), `LD_PRELOAD=${sentinel}\n`);

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_environment_refused:LD_PRELOAD']);
  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(await worktreeCount(project), 1);

  await Deno.writeTextFile(join(project, '.env.deploy'), '');
  Deno.env.set('DYLD_LIBRARY_PATH', sentinel);

  try {
    const host = await withState(state, () => deploy(project, 'homelab', 'main'));

    assertEquals(errorsOf(host.stdout), ['deploy_environment_refused:DYLD_LIBRARY_PATH']);
    assertEquals(host.stdout.includes(sentinel), false);
  } finally {
    Deno.env.delete('DYLD_LIBRARY_PATH');
  }
});

// ── running the script ────────────────────────────────────────────────────

Deno.test('the script gets the values, its own commit and the file variables', async () => {
  const { project, state } = await deployProject('deploy-values');
  const commit = await git(project, 'rev-parse', 'HEAD');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    runAce({
      args: ['deploy', 'homelab', 'v1.0', '--', '--fast', 'a b'],
      cwd: project,
      runner: capturing,
    }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertEquals(done.stdout, '');
  assertStringIncludes(output.stdout, 'own-script:one\n');
  assertStringIncludes(output.stdout, `env=homelab ref=v1.0 commit=${commit} version=v1.0\n`);
  assertStringIncludes(output.stdout, `root=${project} cwd=${join(state, 'ace', 'shop')}`);
  assertStringIncludes(output.stdout, ' args=--fast a b\n');
  assertStringIncludes(output.stdout, `secret=${sentinel}\n`);
  assertEquals(output.stderr, 'to stderr\n');
});

Deno.test('an older tag runs the script it had, not the current one', async () => {
  const { project, state } = await deployProject('deploy-old-script');

  await executable(join(project, 'scripts', 'deploy.sh'), '#!/bin/sh\necho own-script:two');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'two');
  await git(project, 'push', '-q', 'origin', 'main');

  const { runner: capturing, output } = captureRunner();

  await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'v1.0'], cwd: project, runner: capturing }),
  );

  assertStringIncludes(output.stdout, 'own-script:one');
  assertEquals(output.stdout.includes('own-script:two'), false);
});

Deno.test('an argv deploy runs from the worktree with the arguments appended', async () => {
  const { project, state } = await deployProject('deploy-argv');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    runAce({ args: ['deploy', 'plain', 'main', '--', 'more'], cwd: project, runner: capturing }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertStringIncludes(output.stdout, 'args=fixed more\n');
});

Deno.test('--json keeps the envelope alone on stdout', async () => {
  const { project, state } = await deployProject('deploy-json');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: capturing }),
  );

  assertEquals(envelope(done.stdout).operation, 'Deploys.Run');
  assertEquals((envelope(done.stdout).result.data as { result: string }).result, 'succeeded');
  assertEquals(done.stdout.includes(sentinel), false);
  assertEquals(done.stderr.includes(sentinel), false);
  assertStringIncludes(output.stdout, 'own-script:one');
});

Deno.test('a failing script exits non-zero, is recorded and leaves no worktree', async () => {
  const { project, state } = await deployProject('deploy-fails');

  // Files the script leaves behind must not keep the worktree around.
  await executable(
    join(project, 'scripts', 'fails.sh'),
    '#!/bin/sh\necho junk > leftover.txt\nmkdir -p junk/dir\necho x > junk/dir/f\nchmod 500 junk/dir\nexit 7',
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'junk');
  await git(project, 'push', '-q', 'origin', 'main');

  const failed = await withState(state, () => deploy(project, 'fails', 'main'));

  assertEquals(failed.code, 5);
  assertEquals(errorsOf(failed.stdout), ['deploy_failed']);

  const lines = await recordLines(state);

  assertEquals(lines.length, 2);
  assertEquals(lines[0].event, 'started');
  assertEquals(lines[1].event, 'finished');
  assertEquals(lines[1].result, 'failed');
  assertEquals(lines[1].exitCode, 7);
  assertEquals(await worktreeCount(project), 1);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
});

Deno.test('the record has the exact fields and no env value', async () => {
  const { project, state } = await deployProject('deploy-record');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await withState(state, () => deploy(project, 'homelab', 'main'));

  const text = await Deno.readTextFile(join(state, 'ace', 'shop', 'deploys.jsonl'));
  const [started, finished] = await recordLines(state);

  assertEquals(text.includes(sentinel), false);
  assertEquals(Object.keys(started).sort(), [
    'commit',
    'environment',
    'event',
    'id',
    'ref',
    'startedAt',
    'version',
  ]);

  assertEquals(Object.keys(finished).sort(), [
    'commit',
    'environment',
    'event',
    'exitCode',
    'finishedAt',
    'id',
    'ref',
    'result',
    'startedAt',
    'version',
  ]);

  assertEquals(
    { ...finished, id: '', startedAt: '', finishedAt: '' },
    {
      id: '',
      event: 'finished',
      environment: 'homelab',
      ref: 'main',
      commit,
      version: 'v1.0',
      startedAt: '',
      finishedAt: '',
      result: 'succeeded',
      exitCode: 0,
    },
  );
});

Deno.test('a timeout ends the script and its children and is recorded', async () => {
  const { base, project, state } = await deployProject('deploy-timeout');
  const mark = join(base, 'pids');

  Deno.env.set('MARK', mark);

  try {
    const started = Date.now();
    const timedOut = await withState(state, () => deploy(project, 'slow', 'main'));

    assertEquals(timedOut.code, 124);
    assertEquals(errorsOf(timedOut.stdout), ['operation_timeout']);
    assert(Date.now() - started < 8000, 'the script must not run on');
  } finally {
    Deno.env.delete('MARK');
  }

  const lines = await recordLines(state);

  assertEquals(lines[1].result, 'timed_out');
  assertEquals(lines[1].exitCode, null);
  assertEquals(await worktreeCount(project), 1);
  assertEquals(await alive(mark), []);
});

// Which of the pids in the file are still running, after a moment for the dead to be reaped.
async function alive(file: string): Promise<string[]> {
  let living = (await Deno.readTextFile(file)).trim().split('\n');

  for (let attempt = 0; attempt < 20 && living.length; attempt += 1) {
    await delay(100);

    const probes = await Promise.all(
      living.map((pid) =>
        new Deno.Command('/bin/sh', { args: ['-c', 'kill -0 "$0" 2>/dev/null', pid] }).output(),
      ),
    );

    living = living.filter((_, index) => probes[index].success);
  }

  return living;
}

Deno.test('cancelling ends the script, records it and removes the worktree', async () => {
  const { base, project, state } = await deployProject('deploy-cancel');
  const mark = join(base, 'pids');
  const controller = new AbortController();

  await executable(
    join(project, 'scripts', 'fails.sh'),
    '#!/bin/sh\necho "$$" > "$MARK"\nsleep 30 &\necho "$!" >> "$MARK"\nwait',
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'long');
  await git(project, 'push', '-q', 'origin', 'main');

  Deno.env.set('MARK', mark);

  const waiting = (async () => {
    const deadline = Date.now() + 10000;

    while (
      Date.now() < deadline &&
      (await Deno.readTextFile(mark).catch(() => '')).trim().split('\n').length < 2
    ) {
      await delay(50);
    }

    controller.abort();
  })();

  try {
    const cancelled = await withState(state, () =>
      runAce({
        args: ['deploy', 'fails', 'main', '--json'],
        cwd: project,
        runner,
        signal: controller.signal,
      }),
    );

    await waiting;

    assertEquals(cancelled.code, 130);
    assertEquals(errorsOf(cancelled.stdout), ['operation_cancelled']);
  } finally {
    Deno.env.delete('MARK');
  }

  const lines = await recordLines(state);

  assertEquals(lines[1].result, 'cancelled');
  assertEquals(await worktreeCount(project), 1);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await alive(mark), []);
});

// Cancels a deploy once `mark` exists, which the running checkout creates.
async function cancelDuringCheckout(project: string, state: string, mark: string) {
  const controller = new AbortController();

  const waiting = (async () => {
    const deadline = Date.now() + 10000;

    while (Date.now() < deadline && !(await Deno.readTextFile(mark).catch(() => ''))) {
      await delay(20);
    }

    controller.abort();
  })();

  const started = Date.now();

  const cancelled = await withState(state, () =>
    runAce({
      args: ['deploy', 'homelab', 'main', '--json'],
      cwd: project,
      runner,
      signal: controller.signal,
    }),
  );

  await waiting;

  assertEquals(errorsOf(cancelled.stdout), ['operation_cancelled']);
  assert(Date.now() - started < 8000, 'a running checkout must not hold the cancel up');

  // A checkout process that outlived the cancel would write the folder back: give it the time.
  await delay(300);

  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);
  assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
  assertEquals(await recordLinesOrNone(state), null);
}

Deno.test('cancelling during the checkout leaves no folder, without any hook', async () => {
  const { base, project, state } = await deployProject('deploy-cancel-checkout');
  const mark = join(base, 'checkout-running');

  // The checkout runs in a child of `git worktree add`, and this filter holds it there.
  await Deno.writeTextFile(join(project, '.gitattributes'), 'held.txt filter=held\n');
  await Deno.writeTextFile(join(project, 'held.txt'), 'x\n');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'held');
  await git(project, 'push', '-q', 'origin', 'main');
  await git(project, 'config', 'filter.held.smudge', `echo on > ${mark}; cat; sleep 30`);

  await cancelDuringCheckout(project, state, mark);
});

Deno.test('cancelling during a post-checkout hook leaves no folder', async () => {
  const { base, project, state } = await deployProject('deploy-cancel-hook');
  const mark = join(base, 'hook-running');

  await executable(
    join(project, '.git', 'hooks', 'post-checkout'),
    `#!/bin/sh\nsleep 30 &\necho "$!" > ${mark}\nwait`,
  );

  await git(project, 'config', 'core.hooksPath', '.git/hooks');
  await cancelDuringCheckout(project, state, mark);

  assertEquals(await alive(mark), []);
});

Deno.test('a process the script leaves behind does not hold the deploy up', async () => {
  const { project, state } = await deployProject('deploy-left-behind');

  await executable(join(project, 'scripts', 'fails.sh'), '#!/bin/sh\nsleep 20 &\nexit 0');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'daemon');
  await git(project, 'push', '-q', 'origin', 'main');

  const started = Date.now();
  const done = await withState(state, () => deploy(project, 'fails', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assert(Date.now() - started < 10000, 'a child holding stdout must not delay the result');
});

Deno.test('the script path and files resolve from the repository it declares', async () => {
  const { base, project: root, state } = await deployProject('deploy-repository');
  const inner = join(root, 'services', 'api');

  await Deno.mkdir(inner, { recursive: true });
  await git(inner, 'init', '-q', '-b', 'main');
  await Deno.writeTextFile(join(root, '.gitignore'), '.env.deploy\nservices/\n');

  const origin = join(base, 'api.git');

  await git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(inner, 'remote', 'add', 'origin', origin);
  await Deno.mkdir(join(inner, 'bin'));
  await executable(join(inner, 'bin', 'go.sh'), '#!/bin/sh\necho "api:$API_VALUE"');
  await Deno.writeTextFile(join(inner, '.gitignore'), '.env\n');
  await Deno.writeTextFile(join(inner, '.env'), 'API_VALUE=from-repository\n');
  await git(inner, 'add', '.');
  await git(inner, 'commit', '-q', '-m', 'api');
  await git(inner, 'push', '-q', 'origin', 'main');

  await Deno.writeTextFile(
    join(root, 'ace.yaml'),
    `${await Deno.readTextFile(join(root, 'ace.yaml'))}
repositories: { api: { path: services/api } }
`.replace(
      '  fails: {',
      '  api: { script: bin/go.sh, repository: api, environmentFiles: [.env] }\n  fails: {',
    ),
  );

  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    runAce({ args: ['deploy', 'api', 'main'], cwd: root, runner: capturing }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertStringIncludes(output.stdout, 'api:from-repository');
});

Deno.test('run from a named workspace, a deploy is still of the primary checkout', async () => {
  const { base, project, state } = await deployProject('deploy-from-workspace');
  const folder = join(base, 'shop-workspaces', 'other');

  await Deno.mkdir(join(folder, '.ace'), { recursive: true });

  await Deno.writeTextFile(
    join(folder, '.ace', 'workspace.json'),
    JSON.stringify({ schemaVersion: 1, project: 'shop', workspace: 'other', primaryRoot: project }),
  );

  const done = await withState(state, () => deploy(folder, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(envelope(done.stdout).workspace, 'default');
});

Deno.test('deploy takes no workspace: it is about the checkout', async () => {
  const { project, state } = await deployProject('deploy-workspace');

  const refused = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'main', '-w', 'x', '--json'], cwd: project, runner }),
  );

  assertEquals(errorsOf(refused.stdout), ['arguments_invalid']);
});

// ── plan deploy ───────────────────────────────────────────────────────────

const plan = (project: string, ...args: string[]) =>
  runAce({ args: ['plan', 'deploy', ...args], cwd: project, runner });

Deno.test('plan deploy says what would run, fetches nothing and runs nothing', async () => {
  const { project, base, state } = await deployProject('deploy-plan');
  const commit = await git(project, 'rev-parse', 'HEAD');

  // A fetch would fail here, and an as-of-last-fetch answer must not need one.
  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

  const planned = await withState(state, () =>
    plan(project, 'homelab', 'main', '--json', '--', '--fast'),
  );

  assertEquals(planned.code, 0, planned.stdout);

  const data = envelope(planned.stdout).result.data as Record<string, unknown>;

  assertEquals(data.environment, 'homelab');
  assertEquals(data.commit, commit);
  assertEquals(data.version, 'v1.0');
  assertEquals(data.command, ['scripts/deploy.sh', '--fast']);
  assertEquals(data.environmentFiles, ['.env.deploy']);
  assertEquals(data.environmentVariables, ['DEPLOY_SECRET']);
  assertEquals(data.fetched, false);
  assertEquals(data.ready, true);
  assertEquals(await recordLinesOrNone(state), null);
  assertEquals(await worktreeCount(project), 1);

  const human = await withState(state, () => plan(project, 'homelab', 'main'));

  assertStringIncludes(human.stdout, 'scripts/deploy.sh');
  assertStringIncludes(human.stdout, 'as of the last fetch');
  assertStringIncludes(human.stdout, 'DEPLOY_SECRET');
  assertEquals(human.stdout.includes(sentinel), false);
  assertEquals(planned.stdout.includes(sentinel), false);
  assertEquals(planned.stderr.includes(sentinel), false);
});

Deno.test('plan deploy reports every failed check, not the first one', async () => {
  const { project, state } = await deployProject('deploy-plan-failed');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'ahead');
  await Deno.writeTextFile(join(project, 'new.txt'), 'x');
  await Deno.remove(join(project, '.env.deploy'));

  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  const parsed = envelope(planned.stdout) as ReturnType<typeof envelope> & {
    report: { plan: { ready: boolean } };
  };

  assertEquals(planned.code, 3);

  assertEquals(parsed.result.errors, [
    'deploy_tree_dirty',
    'deploy_branch_differs',
    'deploy_environment_file_missing:.env.deploy',
  ]);

  assertEquals(parsed.report.plan.ready, false);

  const human = await withState(state, () => plan(project, 'homelab', 'main'));

  assertStringIncludes(human.stdout, 'deploy_tree_dirty');
  assertStringIncludes(human.stdout, '?? new.txt');
  assertStringIncludes(human.stdout, 'deploy_branch_differs');
  assertStringIncludes(human.stdout, 'as of the last fetch');
});

Deno.test('plan deploy of an unknown environment still checks the rest', async () => {
  const { project, state } = await deployProject('deploy-plan-unknown');

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const planned = await withState(state, () => plan(project, 'nowhere', 'nope', '--json'));

  assertEquals(errorsOf(planned.stdout), [
    'deploy_environment_unknown',
    'deploy_tree_dirty',
    'deploy_ref_unresolved',
  ]);
});

// ── the record ────────────────────────────────────────────────────────────

async function seedRecord(state: string, lines: Record<string, unknown>[]): Promise<void> {
  await Deno.mkdir(join(state, 'ace', 'shop'), { recursive: true });

  await Deno.writeTextFile(
    join(state, 'ace', 'shop', 'deploys.jsonl'),
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\nnot json\n`,
  );
}

const row = (id: string, environment: string, event = 'started') => ({
  id,
  event,
  environment,
  ref: 'main',
  commit: 'c'.repeat(40),
  version: `v-${id}`,
  startedAt: `2026-01-0${id}T00:00:00.000Z`,
});

const finishedRow = (id: string, environment: string, result: string, exitCode: number | null) => ({
  ...row(id, environment, 'finished'),
  finishedAt: `2026-01-0${id}T00:01:00.000Z`,
  result,
  exitCode,
});

Deno.test('deploys lists newest first; a started line alone is unknown', async () => {
  const { project, state } = await deployProject('deploy-list');

  await seedRecord(state, [
    row('1', 'homelab'),
    finishedRow('1', 'homelab', 'succeeded', 0),
    row('2', 'staging'),
    row('3', 'homelab'),
    finishedRow('3', 'homelab', 'failed', 1),
    row('4', 'homelab'),
  ]);

  const listed = await withState(state, () =>
    runAce({ args: ['deploys', '--json'], cwd: project, runner }),
  );

  assertEquals(listed.code, 0, listed.stdout);

  const entries = envelope(listed.stdout).result.data as Record<string, unknown>[];

  assertEquals(
    entries.map(({ version, result, exitCode, finishedAt }) => [
      version,
      result,
      exitCode,
      finishedAt,
    ]),
    [
      ['v-4', 'unknown', null, null],
      ['v-3', 'failed', 1, '2026-01-03T00:01:00.000Z'],
      ['v-2', 'unknown', null, null],
      ['v-1', 'succeeded', 0, '2026-01-01T00:01:00.000Z'],
    ],
  );

  const human = await withState(state, () => runAce({ args: ['deploys'], cwd: project, runner }));

  assertStringIncludes(human.stdout, 'unknown');
  assert(human.stdout.indexOf('v-4') < human.stdout.indexOf('v-1'));
});

Deno.test('deploys filters by environment', async () => {
  const { project, state } = await deployProject('deploy-filter');

  await seedRecord(state, [row('1', 'homelab'), row('2', 'staging'), row('3', 'homelab')]);

  const listed = await withState(state, () =>
    runAce({ args: ['deploys', 'homelab', '--json'], cwd: project, runner }),
  );

  assertEquals(
    (envelope(listed.stdout).result.data as { version: string }[]).map((entry) => entry.version),
    ['v-3', 'v-1'],
  );
});

Deno.test('deploys with no record says so and creates nothing', async () => {
  const { project, state } = await deployProject('deploy-empty');
  const listed = await withState(state, () => runAce({ args: ['deploys'], cwd: project, runner }));

  assertEquals(listed.code, 0);
  assertEquals(listed.stdout, 'No deploys recorded.\n');
  assertEquals(await Deno.stat(state).catch(() => null), null);
});

Deno.test('the record lives in XDG_STATE_HOME and falls back to HOME', async () => {
  const { project, base } = await deployProject('deploy-home');
  const home = join(base, 'home');
  const previous = { HOME: Deno.env.get('HOME'), XDG: Deno.env.get('XDG_STATE_HOME') };

  Deno.env.set('HOME', home);
  Deno.env.delete('XDG_STATE_HOME');

  try {
    const done = await deploy(project, 'homelab', 'main');

    assertEquals(done.code, 0, done.stdout);
    assert(await Deno.stat(join(home, '.local', 'state', 'ace', 'shop', 'deploys.jsonl')));
  } finally {
    Deno.env.set('HOME', previous.HOME as string);

    if (previous.XDG !== undefined) {
      Deno.env.set('XDG_STATE_HOME', previous.XDG);
    }
  }

  assertEquals(await git(project, 'status', '--porcelain'), '');
});

// ── the manifest ──────────────────────────────────────────────────────────

const parseDeploy = (declared: unknown) =>
  ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    deploy: declared,
  });

const referenceErrors = (entry: Record<string, unknown>) => {
  const parsed = parseDeploy({ homelab: entry });

  assert(parsed.success);

  return validateReferences(parsed.data);
};

Deno.test('a deploy has exactly one of script and argv', () => {
  assertEquals(referenceErrors({ script: 'a.sh' }), []);
  assertEquals(referenceErrors({ argv: ['a'] }), []);
  assertEquals(referenceErrors({}), ['deploy_command_invalid']);
  assertEquals(referenceErrors({ script: 'a.sh', argv: ['a'] }), ['deploy_command_invalid']);
});

Deno.test('a deploy script is a relative path without .. segments', () => {
  for (const script of ['/abs/t.sh', 'bin/../t.sh', '../t.sh']) {
    assertEquals(referenceErrors({ script }), ['deploy_command_invalid'], script);
  }
});

Deno.test('a deploy names a declared repository', () => {
  assertEquals(referenceErrors({ script: 'a.sh', repository: 'nope' }), ['repository_unknown']);
});

Deno.test('environment names are slugs', () => {
  for (const name of ['Prod', '1prod', 'pro_d', 'a b', '']) {
    assertEquals(parseDeploy({ [name]: { script: 'a.sh' } }).success, false, name);
  }

  assertEquals(parseDeploy({ 'home-lab2': { script: 'a.sh' } }).success, true);
});

Deno.test('timeoutSeconds defaults to 3600 and stays within 1 to 86400', () => {
  const parsed = parseDeploy({ homelab: { script: 'a.sh' } });

  assert(parsed.success);
  assertEquals(parsed.data.deploy.homelab.timeoutSeconds, 3600);

  for (const timeoutSeconds of [0, -1, 1.5, 86401]) {
    assertEquals(parseDeploy({ homelab: { script: 'a.sh', timeoutSeconds } }).success, false);
  }

  assertEquals(parseDeploy({ homelab: { script: 'a.sh', timeoutSeconds: 86400 } }).success, true);
});

Deno.test('an unknown key in a deploy is refused', () => {
  assertEquals(parseDeploy({ homelab: { script: 'a.sh', host: 'x' } }).success, false);
});

Deno.test('a deploy environment file cannot escape its folder', async () => {
  const { project } = await createProject('deploy-escape', [
    'deploy: { homelab: { script: a.sh, environmentFiles: [../outside] } }',
  ]);

  const refused = await runAce({ args: ['deploys', '--json'], cwd: project, runner });

  assertEquals(errorsOf(refused.stdout), ['deploy_environment_path_invalid']);
});

Deno.test('help names the deploy commands', async () => {
  const { stdout } = await runAce({ args: ['help'], cwd: testRoot, runner });

  assertStringIncludes(stdout, 'deploy <environment> <version|branch> [-- args...]');
  assertStringIncludes(stdout, 'plan deploy <environment> <version|branch>');
  assertStringIncludes(stdout, 'deploys [environment]');
});

// ── repairs: each test holds one reported failure ─────────────────────────

Deno.test('a loader variable in any case is refused by name, before the started line', async () => {
  const { project, state } = await deployProject('deploy-loader-case');

  for (const name of ['ld_foo', 'Ld_Foo', 'dyld_library_path']) {
    Deno.env.set(name, sentinel);

    try {
      const refused = await withState(state, () => deploy(project, 'homelab', 'main'));
      const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

      assertEquals(refused.code, 3);
      assertEquals(errorsOf(refused.stdout), [`deploy_environment_refused:${name}`]);
      assertEquals(refused.stdout.includes(sentinel), false);
      assertEquals(planned.code, 3);
      assertEquals(errorsOf(planned.stdout), [`deploy_environment_refused:${name}`]);
      assertEquals(planned.stdout.includes(sentinel), false);
    } finally {
      Deno.env.delete(name);
    }
  }

  assertEquals(await recordLinesOrNone(state), null);
  assertEquals(await worktreesLeft(state), []);
});

Deno.test('only what the runtime refuses is refused: a blank value passes', async () => {
  const { project, state } = await deployProject('deploy-loader-blank');

  await Deno.writeTextFile(join(project, '.env.deploy'), 'ld_blank="  "\nLDFOO=x\n');

  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
});

Deno.test('cleanup leaves the registration of a worktree Ace does not own', async () => {
  const { base, project, state } = await deployProject('deploy-other-worktree');
  const mine = join(base, 'mine');

  await executable(
    join(project, 'scripts', 'fails.sh'),
    '#!/bin/sh\nmkdir ro\ntouch ro/f\nchmod a-w ro',
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'read-only folder');
  await git(project, 'push', '-q', 'origin', 'main');
  await git(project, 'worktree', 'add', '-q', mine, '-b', 'mine');
  await Deno.rename(mine, `${mine}.away`);

  const done = await withState(state, () => deploy(project, 'fails', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 2);

  await Deno.rename(`${mine}.away`, mine);

  assertEquals(await git(mine, 'status', '--porcelain'), '');
});

Deno.test('plan deploy reports a missing file as well as an unresolved ref', async () => {
  const { project, state } = await deployProject('deploy-plan-no-commit');

  await Deno.remove(join(project, '.env.deploy'));

  const planned = await withState(state, () => plan(project, 'homelab', 'nosuch', '--json'));

  assertEquals(planned.code, 3);

  assertEquals(errorsOf(planned.stdout), [
    'deploy_ref_unresolved',
    'deploy_environment_file_missing:.env.deploy',
  ]);
});

Deno.test('a worktree the script locked is still removed', async () => {
  const { project, state } = await deployProject('deploy-locked');

  await executable(
    join(project, 'scripts', 'fails.sh'),
    '#!/bin/sh\ngit worktree lock "$PWD" --reason busy',
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'locks');
  await git(project, 'push', '-q', 'origin', 'main');

  const done = await withState(state, () => deploy(project, 'fails', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);
});

Deno.test('a cut-off last line does not swallow the next started line', async () => {
  const { project, state } = await deployProject('deploy-cut-off');
  const file = join(state, 'ace', 'shop', 'deploys.jsonl');

  await Deno.mkdir(join(state, 'ace', 'shop'), { recursive: true });
  await Deno.writeTextFile(file, '{"id":"cut');
  await appendLine(join(state, 'ace', 'shop'), { ...row('1', 'homelab'), event: 'started' });

  assertEquals((await Deno.readTextFile(file)).split('\n')[0], '{"id":"cut');

  const listed = await withState(state, () =>
    runAce({ args: ['deploys', '--json'], cwd: project, runner }),
  );

  assertEquals(listed.code, 0, listed.stdout);

  assertEquals(
    (envelope(listed.stdout).result.data as { version: string; result: string }[]).map(
      ({ version, result }) => [version, result],
    ),
    [['v-1', 'unknown']],
  );
});

Deno.test('a working folder missing at the commit is refused in plan and deploy', async () => {
  const { project, state } = await deployProject('deploy-folder');
  const folder = join(project, 'app');

  await Deno.mkdir(folder);
  await git(project, 'mv', 'ace.yaml', 'compose.yaml', 'app');
  await git(project, 'commit', '-q', '-m', 'moved');
  await git(project, 'push', '-q', 'origin', 'main');

  const planned = await withState(state, () => plan(folder, 'plain', 'v1.0', '--json'));
  const refused = await withState(state, () => deploy(folder, 'plain', 'v1.0'));

  assertEquals(planned.code, 3);
  assertEquals(errorsOf(planned.stdout), ['deploy_folder_missing:app']);
  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_folder_missing:app']);
  assertEquals(await recordLinesOrNone(state), null);
  assertEquals(await worktreesLeft(state), []);
});

Deno.test('a repository path that is not itself a Git root is refused', async () => {
  const { project, state } = await deployProject('deploy-enclosing');
  const inner = join(project, 'vendor', 'other');

  await Deno.mkdir(inner, { recursive: true });
  await Deno.writeTextFile(join(inner, 'tracked.txt'), 'x\n');

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    `${await Deno.readTextFile(join(project, 'ace.yaml'))}
repositories: { other: { path: vendor/other } }
`.replace('  fails: {', '  other: { argv: [pwd], repository: other }\n  fails: {'),
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'vendored');
  await git(project, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'other', 'main'));
  const planned = await withState(state, () => plan(project, 'other', 'main', '--json'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_repository_missing']);
  assertEquals(errorsOf(planned.stdout), ['deploy_repository_missing']);
  assertEquals(await recordLinesOrNone(state), null);
});

const readOnlyRecord = 'chmod a-w "$XDG_STATE_HOME/ace/shop/deploys.jsonl"';

Deno.test('a record that cannot be finished keeps the result of a failed script', async () => {
  const { project, state } = await deployProject('deploy-record-failed');

  await executable(join(project, 'scripts', 'fails.sh'), `#!/bin/sh\n${readOnlyRecord}\nexit 7`);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'read-only record');
  await git(project, 'push', '-q', 'origin', 'main');

  const failed = await withState(state, () => deploy(project, 'fails', 'main'));

  const parsed = envelope(failed.stdout) as ReturnType<typeof envelope> & {
    report: { childExitCode: number };
  };

  assertEquals(failed.code, 5);
  assertEquals(parsed.result.errors, ['deploy_failed', 'deploy_record_failed']);
  assertEquals(parsed.report.childExitCode, 7);
  assertEquals(await worktreesLeft(state), []);
});

Deno.test('a record that cannot be finished keeps the result of a good script', async () => {
  const { project, state } = await deployProject('deploy-record-failed-ok');

  await executable(join(project, 'scripts', 'fails.sh'), `#!/bin/sh\n${readOnlyRecord}`);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'read-only record');
  await git(project, 'push', '-q', 'origin', 'main');

  const done = await withState(state, () => deploy(project, 'fails', 'main'));
  const data = envelope(done.stdout).result.data as { result: string; recorded: boolean };

  assertEquals(done.code, 0, done.stdout);
  assertEquals([data.result, data.recorded], ['succeeded', false]);

  await Deno.chmod(join(state, 'ace', 'shop', 'deploys.jsonl'), 0o644);

  const human = await withState(state, () =>
    runAce({ args: ['deploy', 'fails', 'main'], cwd: project, runner }),
  );

  assertEquals(human.code, 0, human.stdout);
  assertStringIncludes(human.stdout, 'deploy_record_failed');
});

Deno.test('a record that cannot be read has its own identifier and says what to do', async () => {
  const { project, state } = await deployProject('deploy-record-unreadable');
  const file = join(state, 'ace', 'shop', 'deploys.jsonl');

  await Deno.mkdir(file, { recursive: true });

  const listed = await withState(state, () =>
    runAce({ args: ['deploys', '--json'], cwd: project, runner }),
  );

  assertEquals(listed.code, 3);
  assertEquals(errorsOf(listed.stdout), [`deploy_record_unreadable:${file}`]);

  const human = await withState(state, () => runAce({ args: ['deploys'], cwd: project, runner }));

  assertStringIncludes(human.stdout, `${file} cannot be read`);
});

// The real entry point, because signal listeners live outside `runCli`.
function spawnAce(cwd: string, args: string[], env: Record<string, string>) {
  const source = dirname(dirname(fromFileUrl(import.meta.url)));

  return new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--no-prompt',
      '--allow-all',
      '--config',
      join(source, 'deno.json'),
      join(source, 'src', 'cli.ts'),
      ...args,
    ],
    cwd,
    env,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
}

async function waitForText(file: string): Promise<string> {
  const deadline = Date.now() + 60000;
  let text = '';

  while (Date.now() < deadline && !text.trim()) {
    await delay(20);
    text = await Deno.readTextFile(file).catch(() => '');
  }

  assert(text.trim(), `nothing was written to ${file}`);

  return text.trim();
}

Deno.test('a closed terminal cancels a deploy', async () => {
  const { base, project, state } = await deployProject('deploy-hangup');
  const mark = join(base, 'running');

  await executable(
    join(project, 'scripts', 'fails.sh'),
    `#!/bin/sh\necho "$$" > ${mark}\nsleep 30 &\necho "$!" >> ${mark}\nwait`,
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'long');
  await git(project, 'push', '-q', 'origin', 'main');

  const child = spawnAce(project, ['deploy', 'fails', 'main'], { XDG_STATE_HOME: state });

  await waitForText(mark);
  child.kill('SIGHUP');

  const { code } = await child.output();

  assertEquals(code, 130);
  assertEquals((await recordLines(state))[1].result, 'cancelled');
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await alive(mark), []);
});

Deno.test('a closed terminal ends any other command the way the system does', async () => {
  const { base, project } = await deployProject('deploy-hangup-other');
  const tools = join(base, 'tools');
  const mark = join(base, 'docker-running');

  await Deno.mkdir(tools);
  await executable(join(tools, 'docker'), `#!/bin/sh\necho "$$" > ${mark}\nexec sleep 30`);

  const child = spawnAce(project, ['status'], {
    PATH: `${tools}:${Deno.env.get('PATH')}`,
  });

  const docker = await waitForText(mark);

  child.kill('SIGHUP');

  const status = await child.output();

  await new Deno.Command('/bin/sh', { args: ['-c', 'kill "$0"', docker] }).output();

  assertEquals([status.code, status.signal], [129, 'SIGHUP']);
});

// ── what a ref means, and what origin has ─────────────────────────────────

// A second commit on `main`, pushed, so `HEAD~1` has somewhere to go, and origin/HEAD set.
async function pushedHistory(name: string) {
  const made = await deployProject(name);

  await git(made.project, 'commit', '-q', '--allow-empty', '-m', 'two');
  await git(made.project, 'push', '-q', 'origin', 'main');
  await git(made.project, 'remote', 'set-head', 'origin', 'main');

  return made;
}

// A commit no branch holds, on origin only through the tag; the checkout stays on `main`.
async function pushTagOnNoBranch(project: string, tag: string, ...tagFlags: string[]) {
  await git(project, 'checkout', '-q', '--detach');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'on no branch');
  await git(project, 'tag', ...tagFlags, tag);
  await git(project, 'push', '-q', 'origin', `refs/tags/${tag}`);

  const commit = await git(project, 'rev-parse', 'HEAD');

  await git(project, 'checkout', '-q', 'main');

  return commit;
}

// Moves a tag on origin only, as someone else's force push would.
async function retagOnOrigin(base: string, origin: string, tag: string, ...tagFlags: string[]) {
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'retagged');
  await git(other, 'tag', '-f', ...tagFlags, tag);
  await git(other, 'push', '-q', '--force', 'origin', `refs/tags/${tag}`);
}

type PlanData = { ready: boolean; commit: string | null; checks: Record<string, unknown>[] };

const planData = (stdout: string) => envelope(stdout).result.data as PlanData;

async function deployedCommit(state: string): Promise<unknown> {
  return (await recordLines(state)).at(-1)?.commit;
}

Deno.test('an unpushed HEAD is refused, not read as the default branch of origin', async () => {
  const { project, state } = await pushedHistory('deploy-head-local');

  await git(project, 'checkout', '-q', '-b', 'feat');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local');

  const refused = await withState(state, () => deploy(project, 'homelab', 'HEAD'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);
  assertEquals(await recordLinesOrNone(state), null);

  const planned = await withState(state, () => plan(project, 'homelab', 'HEAD', '--json'));

  assertEquals(errorsOf(planned.stdout), ['deploy_commit_unpublished']);
});

Deno.test('a pushed HEAD deploys that commit, on any branch and detached', async () => {
  const { project, state } = await pushedHistory('deploy-head-pushed');

  await git(project, 'checkout', '-q', '-b', 'feat');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'pushed');
  await git(project, 'push', '-q', 'origin', 'feat');

  const commit = await git(project, 'rev-parse', 'HEAD');
  const onBranch = await withState(state, () => deploy(project, 'homelab', 'HEAD'));

  assertEquals(onBranch.code, 0, onBranch.stdout);
  assertEquals(await deployedCommit(state), commit);

  await git(project, 'checkout', '-q', '--detach', 'main~1');

  const older = await git(project, 'rev-parse', 'HEAD');
  const detached = await withState(state, () => deploy(project, 'homelab', 'HEAD'));

  assertEquals(detached.code, 0, detached.stdout);
  assertEquals(await deployedCommit(state), older);

  const planned = await withState(state, () => plan(project, 'homelab', 'HEAD', '--json'));

  assertEquals(planData(planned.stdout).commit, older);
});

Deno.test(
  'a branch deleted on origin is refused, and the plan stays as of the last fetch',
  async () => {
    const { project, origin, state } = await deployProject('deploy-gone');

    await git(project, 'checkout', '-q', '-b', 'gone');
    await git(project, 'commit', '-q', '--allow-empty', '-m', 'only here');
    await git(project, 'push', '-q', 'origin', 'gone');

    const commit = await git(project, 'rev-parse', 'HEAD');

    await git(project, 'checkout', '-q', 'main');
    await git(origin, 'update-ref', '-d', 'refs/heads/gone');

    const planned = await withState(state, () => plan(project, 'homelab', 'gone', '--json'));

    assertEquals(planned.code, 0, planned.stdout);

    const named = await withState(state, () => deploy(project, 'homelab', 'gone'));

    assertEquals(named.code, 3);
    assertEquals(errorsOf(named.stdout), ['deploy_commit_unpublished']);

    const bySha = await withState(state, () => deploy(project, 'homelab', commit));

    assertEquals(errorsOf(bySha.stdout), ['deploy_commit_unpublished']);

    await git(project, 'branch', '-q', '-D', 'gone');

    const noBranch = await withState(state, () => deploy(project, 'homelab', 'gone'));

    assertEquals(errorsOf(noBranch.stdout), ['deploy_ref_unresolved']);
    assertEquals(await recordLinesOrNone(state), null);
  },
);

Deno.test('a tag origin has at another commit is refused, in either form of the name', async () => {
  const { base, project, origin, state } = await deployProject('deploy-tag-moved');

  await retagOnOrigin(base, origin, 'v1.0');

  for (const ref of ['v1.0', 'refs/tags/v1.0']) {
    const refused = await withState(state, () => deploy(project, 'homelab', ref));

    assertEquals(refused.code, 3);
    assertEquals(errorsOf(refused.stdout), ['deploy_tag_differs']);
  }

  const human = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'v1.0'], cwd: project, runner }),
  );

  assertStringIncludes(human.stdout, 'deploy_tag_differs');
  assertStringIncludes(human.stdout, 'git fetch origin tag');
  assertEquals(await recordLinesOrNone(state), null);
});

Deno.test('an annotated tag is compared by the commit it holds', async () => {
  const { base, project, origin, state } = await deployProject('deploy-tag-annotated');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await git(project, 'tag', '-a', '-m', 'release', 'v2.0');
  await git(project, 'push', '-q', 'origin', 'refs/tags/v2.0');

  const done = await withState(state, () => deploy(project, 'homelab', 'v2.0'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await deployedCommit(state), commit);

  await retagOnOrigin(base, origin, 'v2.0', '-a', '-m', 'moved');

  const refused = await withState(state, () => deploy(project, 'homelab', 'v2.0'));

  assertEquals(errorsOf(refused.stdout), ['deploy_tag_differs']);
});

Deno.test('a tag on origin publishes a commit no branch holds', async () => {
  for (const [name, flags] of [
    ['light', []],
    ['annotated', ['-a', '-m', 'release']],
  ] as const) {
    const { project, state } = await deployProject(`deploy-tag-only-${name}`);
    const commit = await pushTagOnNoBranch(project, 'v3.0', ...flags);

    for (const ref of ['v3.0', commit]) {
      const done = await withState(state, () => deploy(project, 'homelab', ref));

      assertEquals(done.code, 0, `${name} ${ref} ${done.stdout}`);
      assertEquals(await deployedCommit(state), commit);
    }
  }
});

Deno.test('a commit under a tag of origin is published, by sha and by revision', async () => {
  const { project, state } = await deployProject('deploy-tag-parent');

  await git(project, 'checkout', '-q', '--detach');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'first on no branch');

  const parent = await git(project, 'rev-parse', 'HEAD');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'second on no branch');
  await git(project, 'tag', 'v4.0');
  await git(project, 'push', '-q', 'origin', 'refs/tags/v4.0');
  await git(project, 'checkout', '-q', 'main');

  for (const ref of [parent, 'v4.0~1']) {
    const done = await withState(state, () => deploy(project, 'homelab', ref));

    assertEquals(done.code, 0, `${ref} ${done.stdout}`);
    assertEquals(await deployedCommit(state), parent);
  }
});

Deno.test('a local tag on a pushed commit still deploys', async () => {
  const { project, state } = await deployProject('deploy-tag-local');

  await git(project, 'tag', 'mine');

  assertEquals((await withState(state, () => deploy(project, 'homelab', 'mine'))).code, 0);
});

Deno.test('tags that cannot be read from origin refuse like a failed fetch', async () => {
  const { base, project, state } = await deployProject('deploy-tags-unread');
  const script = join(base, 'upload-pack.sh');
  const seen = join(base, 'seen');

  // The fetch is let through and the look at the tags that follows it is not.
  await executable(
    script,
    `#!/bin/sh\nif [ -e "${seen}" ]; then echo "tags refused" >&2; exit 1; fi\n: > "${seen}"\nexec git-upload-pack "$@"`,
  );

  await git(project, 'config', 'remote.origin.uploadpack', script);

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), ['deploy_fetch_failed']);
  assertStringIncludes(refused.stdout, 'tags refused');
  assertEquals(await recordLinesOrNone(state), null);
});

Deno.test('a plan cannot confirm a local tag: it says so, and deploy decides', async () => {
  const { base, project, origin, state } = await deployProject('deploy-plan-tag');

  await git(project, 'checkout', '-q', '--detach');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'on no branch');
  await git(project, 'tag', 'v5.0');

  const commit = await git(project, 'rev-parse', 'HEAD');

  await git(project, 'checkout', '-q', 'main');

  // A plan that reached for the network would fail here.
  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

  for (const ref of ['v5.0', commit]) {
    const planned = await withState(state, () => plan(project, 'homelab', ref, '--json'));
    const data = planData(planned.stdout);
    const check = data.checks.find(({ name }) => name === 'commit is on origin');

    assertEquals(planned.code, 0, planned.stdout);
    assertEquals(data.ready, true);
    assertEquals(data.commit, commit);
    assertEquals(check?.error, null);
    assertStringIncludes(String(check?.note), 'cannot be confirmed without the network');
    assertStringIncludes(String(check?.note), 'ace deploy');
  }

  const human = await withState(state, () => plan(project, 'homelab', 'v5.0'));

  assertEquals(human.code, 0);
  assertStringIncludes(human.stdout, 'cannot be confirmed without the network');

  await git(project, 'remote', 'set-url', 'origin', origin);

  const refused = await withState(state, () => deploy(project, 'homelab', 'v5.0'));

  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);

  await git(project, 'push', '-q', 'origin', 'refs/tags/v5.0');

  assertEquals((await withState(state, () => deploy(project, 'homelab', 'v5.0'))).code, 0);
});

Deno.test('a plan of a commit on an origin branch has no note', async () => {
  const { project, state } = await deployProject('deploy-plan-no-note');
  const planned = await withState(state, () => plan(project, 'homelab', 'v1.0', '--json'));
  const check = planData(planned.stdout).checks.find(({ name }) => name === 'commit is on origin');

  assertEquals(check, { name: 'commit is on origin', error: null });
});

Deno.test('revision syntax resolves as a commit and has to be published', async () => {
  const { project, state } = await pushedHistory('deploy-revision');
  const older = await git(project, 'rev-parse', 'HEAD~1');

  for (const ref of ['HEAD~1', 'main~1', 'main^', 'v1.0^0']) {
    const done = await withState(state, () => deploy(project, 'homelab', ref));

    assertEquals(done.code, 0, `${ref} ${done.stdout}`);
    assertEquals(await deployedCommit(state), older);
  }

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local');

  const refused = await withState(state, () => deploy(project, 'homelab', 'HEAD^0'));

  assertEquals(errorsOf(refused.stdout), ['deploy_commit_unpublished']);

  for (const ref of ['main~9', 'a..b']) {
    const missing = await withState(state, () => plan(project, 'homelab', ref, '--json'));

    assertEquals(errorsOf(missing.stdout), ['deploy_ref_unresolved'], ref);
  }
});

// Both commands refuse the same way, before anything is recorded.
async function assertEnvironmentRefused(project: string, state: string, error: string) {
  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  assertEquals(planned.code, 3);
  assertEquals(errorsOf(planned.stdout), [error]);

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [error]);
  assertEquals(await recordLinesOrNone(state), null);

  return refused;
}

Deno.test('an environment file that is a folder is refused by name', async () => {
  const { project, state } = await deployProject('deploy-env-folder');

  await Deno.remove(join(project, '.env.deploy'));
  await Deno.mkdir(join(project, '.env.deploy'));

  await assertEnvironmentRefused(project, state, 'deploy_environment_file_unreadable:.env.deploy');
});

Deno.test('an unreadable environment file is not called malformed', async () => {
  const { project, state } = await deployProject('deploy-env-mode');

  await Deno.chmod(join(project, '.env.deploy'), 0o000);

  await assertEnvironmentRefused(project, state, 'deploy_environment_file_unreadable:.env.deploy');

  const human = await withState(state, () =>
    runAce({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(human.stdout, '.env.deploy cannot be read');
  assertEquals(human.stdout.includes('malformed'), false);
});

Deno.test('a value holding NUL is refused by variable name, without the value', async () => {
  const { project, state } = await deployProject('deploy-env-nul');

  await Deno.writeTextFile(join(project, '.env.deploy'), `HOLDS_NUL=a\0${sentinel}\n`);

  const refused = await assertEnvironmentRefused(
    project,
    state,
    'deploy_environment_value_refused:HOLDS_NUL',
  );

  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(refused.stderr.includes(sentinel), false);
});

Deno.test('a task environment file that is a folder is an identifier, not a crash', async () => {
  const { base } = await deployProject('deploy-env-loader');

  assertEquals(await loadEnvironmentFiles([base]), {
    success: false,
    errors: ['environment_file_unreadable'],
  });
});

Deno.test('cleanup_incomplete names the worktree left behind', () => {
  const path = '/state/ace/shop/worktrees/one';

  const failedDeploy: Envelope = {
    schemaVersion: 1,
    invocationId: 'one',
    projectId: 'shop',
    workspace: null,
    operation: 'Deploys.Run',
    result: { success: false, errors: ['deploy_failed', 'cleanup_incomplete'] },
    report: { cleanupComplete: false, worktree: path },
  };

  assertStringIncludes(renderEnvelope(failedDeploy, false), path);
});
