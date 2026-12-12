import { assert, assertEquals, assertStringIncludes } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { type Envelope, exitCode, renderEnvelope } from '@/cli/output.ts';
import { fail } from '@/core/operation.ts';
import { resolveRef } from '@/deploys/queries/resolveRef.ts';
import { loadEnvironmentFiles } from '@/tasks/queries/environmentFiles.ts';
import { createGit } from '@/git/git.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { createProject, envelope, git, runAce, testRoot } from './helpers/derivedProject.ts';
import { outcome } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';

const sentinel = 'sentinel-value-must-stay-hidden';
const { signal } = new AbortController();

const delay = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

// The commands under test touch no Docker: anything but Git and the script is a test failure.
const runner = createProcessRunner({ sink: { write: () => Promise.resolve() } });

type Output = { stdout: string; stderr: string };

const temporaryFolder = (state: string) => join(dirname(state), 'tmp');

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

// A project with a bare `origin`, one pushed commit on `main` tagged v1.0, an isolated temporary
// folder and a state folder that must never appear. Deno.env is set for the length of the test,
// because that is where Ace finds the temporary folder.
async function deployProject(name: string) {
  // A Git repository, and some tests declare repositories later, which folder workspaces forbid.
  const { base, project } = await createProject(name, [
    'workspaces: { mode: worktree }',
    ...manifest,
  ]);

  const origin = join(base, 'origin.git');
  const state = join(base, 'state');

  await Deno.mkdir(temporaryFolder(state));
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
  const variables = { XDG_STATE_HOME: state, TMPDIR: temporaryFolder(state) };
  const previous = Object.keys(variables).map((key) => [key, Deno.env.get(key)] as const);

  Object.entries(variables).forEach(([key, value]) => Deno.env.set(key, value));

  try {
    return await body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        Deno.env.delete(key);
      } else {
        Deno.env.set(key, value);
      }
    }
  }
}

// Each run is a second later than the last, so two deploys in a test never share a tag.
let ticks = 0;

const nextSecond = () => {
  ticks += 1;

  return new Date(Date.UTC(2026, 9, 31, 5, 8, 17) + ticks * 1000);
};

const ace = (options: Parameters<typeof runAce>[0]) => runAce({ now: nextSecond, ...options });

const deploy = (project: string, ...args: string[]) =>
  ace({ args: ['deploy', ...args, '--json'], cwd: project, runner });

const errorsOf = (stdout: string) => envelope(stdout).result.errors;

type PushedTag = { tag: string; commit: string; result: string };

// The deploy tags `origin` holds, oldest first. Git answers from the bare remote itself.
async function deployTags(state: string): Promise<PushedTag[]> {
  const listed = await git(
    dirname(state),
    'ls-remote',
    '--tags',
    join(dirname(state), 'origin.git'),
    'refs/tags/deploy/*',
  );

  return listed
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [commit, ref] = line.split('\t');

      return {
        tag: ref.replace('refs/tags/', ''),
        commit,
        result: ref.split('-').at(-1) as string,
      };
    });
}

async function worktreeCount(project: string): Promise<number> {
  return (await git(project, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

function worktreesLeft(state: string): Promise<string[]> {
  return Promise.resolve(Array.from(Deno.readDirSync(temporaryFolder(state)), (e) => e.name));
}

// ── the checks, in order ──────────────────────────────────────────────────

cleanTest('an unknown environment is refused before anything else', async () => {
  const { project, state } = await deployProject('deploy-unknown');

  await Deno.writeTextFile(join(project, 'dirty.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'nowhere', 'main'));

  assertEquals(refused.code, 2);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_environment_unknown' }]);
});

cleanTest('a tracked change refuses the deploy and names the file', async () => {
  const { project, state } = await deployProject('deploy-dirty');

  await Deno.writeTextFile(join(project, '.gitignore'), 'changed\n.env.deploy\n');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_tree_dirty' }]);
  assertStringIncludes(refused.stdout, '.gitignore');
});

cleanTest('an untracked file refuses the deploy, an ignored one does not', async () => {
  const { project, state } = await deployProject('deploy-untracked');

  await Deno.writeTextFile(join(project, 'ignored.txt'), 'x');
  assertEquals((await withState(state, () => deploy(project, 'homelab', 'main'))).code, 0);

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_tree_dirty' }]);
});

cleanTest('a failed fetch refuses the deploy and keeps git words', async () => {
  const { project, base, state } = await deployProject('deploy-fetch');

  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_fetch_failed' }]);
  assertEquals(await deployTags(state), []);
});

cleanTest('a fetch that fails is checked after the working tree', async () => {
  const { project, base, state } = await deployProject('deploy-fetch-order');

  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));
  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_tree_dirty' }]);
});

cleanTest('a ref that does not resolve is refused', async () => {
  const { project, state } = await deployProject('deploy-ref');
  const refused = await withState(state, () => deploy(project, 'homelab', 'no-such-ref'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_ref_unresolved' }]);
});

cleanTest('a ref that could be read as an option never reaches git', async () => {
  const { project } = await deployProject('deploy-flag');

  // The argument parser stops a leading dash first, so the check is asked directly.
  for (const ref of ['--upload-pack=x', '-x', '-', '']) {
    const resolved = await resolveRef({ git: createGit({ runner, signal }), root: project, ref });

    assertEquals(resolved, { commit: null, error: 'deploy_ref_invalid' }, ref);
  }
});

cleanTest('a version that reads as a number stays text', async () => {
  const { project, state } = await deployProject('deploy-number');

  await git(project, 'tag', '1.20');
  await git(project, 'push', '-q', 'origin', '--tags');

  const done = await withState(state, () => deploy(project, 'homelab', '1.20'));

  assertEquals(done.code, 0, done.stdout);

  assertEquals((envelope(done.stdout).result.data as { ref: unknown }).ref, '1.20');
});

cleanTest('a commit that is on no origin branch is refused', async () => {
  const { project, state } = await deployProject('deploy-unpublished');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local only');

  const commit = await git(project, 'rev-parse', 'HEAD');
  const refused = await withState(state, () => deploy(project, 'homelab', commit));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);
});

cleanTest('a local tag on an unpublished commit is refused', async () => {
  const { project, state } = await deployProject('deploy-unpublished-tag');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local only');
  await git(project, 'tag', 'v9');

  const refused = await withState(state, () => deploy(project, 'homelab', 'v9'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);
});

cleanTest('a branch that never reached origin is refused', async () => {
  const { project, state } = await deployProject('deploy-unpushed-branch');

  await git(project, 'branch', 'feature');

  const refused = await withState(state, () => deploy(project, 'homelab', 'feature'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);
});

cleanTest('a local branch ahead of origin is refused', async () => {
  const { project, state } = await deployProject('deploy-ahead');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'ahead');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_branch_differs' }]);
});

cleanTest('a local branch behind origin is refused and origin is what was fetched', async () => {
  const { base, project, origin, state } = await deployProject('deploy-behind');
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'on origin');
  await git(other, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_branch_differs' }]);
});

cleanTest('a branch only on origin deploys origin/<branch>', async () => {
  const { base, project, origin, state } = await deployProject('deploy-remote-branch');
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'checkout', '-q', '-b', 'staging');
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'staging');
  await git(other, 'push', '-q', 'origin', 'staging');

  const done = await withState(state, () => deploy(project, 'homelab', 'staging'));

  assertEquals(done.code, 0, done.stdout);

  assertEquals(await deployedCommit(state), await git(other, 'rev-parse', 'HEAD'));
});

cleanTest('a name that is both a tag and a branch is refused until it is spelled out', async () => {
  const { project, state } = await deployProject('deploy-ambiguous');

  await git(project, 'tag', 'main');

  const refused = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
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

cleanTest('a script missing at the commit is refused, even when present now', async () => {
  const { project, state } = await deployProject('deploy-missing-script');

  await executable(join(project, 'scripts', 'absent.sh'), '#!/bin/sh\necho later');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'adds it');
  await git(project, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'absent', 'v1.0'));

  assertEquals(errorsOf(refused.stdout), [
    { id: 'deploy_script_missing', script: 'scripts/absent.sh' },
  ]);

  assertEquals(await deployTags(state), []);
  assertEquals(await worktreeCount(project), 1);
});

cleanTest('a script without the executable bit is refused', async () => {
  const { project, state } = await deployProject('deploy-mode');

  await Deno.chmod(join(project, 'scripts', 'deploy.sh'), 0o644);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'mode');
  await git(project, 'push', '-q', 'origin', 'main');

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(errorsOf(refused.stdout), [
    { id: 'deploy_script_not_executable', script: 'scripts/deploy.sh' },
  ]);
});

cleanTest('a missing environment file is refused by name', async () => {
  const { project, state } = await deployProject('deploy-missing-file');
  const refused = await withState(state, () => deploy(project, 'needs', 'main'));

  assertEquals(errorsOf(refused.stdout), [
    { id: 'deploy_environment_file_missing', file: '.env.absent' },
  ]);

  assertEquals(await deployTags(state), []);
});

cleanTest('a malformed environment file is refused without its contents', async () => {
  const { project, state } = await deployProject('deploy-malformed');

  await Deno.writeTextFile(join(project, '.env.deploy'), `not an assignment ${sentinel}\n`);

  const refused = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(refused.stdout, 'deploy_environment_file_malformed:');
  assertStringIncludes(refused.stdout, '.env.deploy');
  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(refused.stderr.includes(sentinel), false);
});

cleanTest('LD_ and DYLD_ names are a clear refusal without their value', async () => {
  const { project, state } = await deployProject('deploy-loader');

  await Deno.writeTextFile(join(project, '.env.deploy'), `LD_PRELOAD=${sentinel}\n`);

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [
    { id: 'deploy_environment_refused', variable: 'LD_PRELOAD' },
  ]);

  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(await worktreeCount(project), 1);

  await Deno.writeTextFile(join(project, '.env.deploy'), '');
  Deno.env.set('DYLD_LIBRARY_PATH', sentinel);

  try {
    const host = await withState(state, () => deploy(project, 'homelab', 'main'));

    assertEquals(errorsOf(host.stdout), [
      { id: 'deploy_environment_refused', variable: 'DYLD_LIBRARY_PATH' },
    ]);

    assertEquals(host.stdout.includes(sentinel), false);
  } finally {
    Deno.env.delete('DYLD_LIBRARY_PATH');
  }
});

// ── running the script ────────────────────────────────────────────────────

cleanTest('the script gets the values, its own commit and the file variables', async () => {
  const { project, state } = await deployProject('deploy-values');
  const commit = await git(project, 'rev-parse', 'HEAD');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    ace({
      args: ['deploy', 'homelab', 'v1.0', '--', '--fast', 'a b'],
      cwd: project,
      runner: capturing,
    }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertEquals(done.stdout, '');
  assertStringIncludes(output.stdout, 'own-script:one\n');
  assertStringIncludes(output.stdout, `env=homelab ref=v1.0 commit=${commit} version=v1.0\n`);
  assertStringIncludes(output.stdout, `root=${project} cwd=${temporaryFolder(state)}/ace-deploy-`);
  assertStringIncludes(output.stdout, ' args=--fast a b\n');
  assertStringIncludes(output.stdout, `secret=${sentinel}\n`);
  assertEquals(output.stderr, 'to stderr\n');
});

cleanTest('an older tag runs the script it had, not the current one', async () => {
  const { project, state } = await deployProject('deploy-old-script');

  await executable(join(project, 'scripts', 'deploy.sh'), '#!/bin/sh\necho own-script:two');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'two');
  await git(project, 'push', '-q', 'origin', 'main');

  const { runner: capturing, output } = captureRunner();

  await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'v1.0'], cwd: project, runner: capturing }),
  );

  assertStringIncludes(output.stdout, 'own-script:one');
  assertEquals(output.stdout.includes('own-script:two'), false);
});

cleanTest('an argv deploy runs from the worktree with the arguments appended', async () => {
  const { project, state } = await deployProject('deploy-argv');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'plain', 'main', '--', 'more'], cwd: project, runner: capturing }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertStringIncludes(output.stdout, 'args=fixed more\n');
});

cleanTest('--json keeps the envelope alone on stdout', async () => {
  const { project, state } = await deployProject('deploy-json');
  const { runner: capturing, output } = captureRunner();

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: capturing }),
  );

  assertEquals(envelope(done.stdout).operation, 'Deploys.Run');
  assertEquals((envelope(done.stdout).result.data as { result: string }).result, 'succeeded');
  assertEquals(done.stdout.includes(sentinel), false);
  assertEquals(done.stderr.includes(sentinel), false);
  assertStringIncludes(output.stdout, 'own-script:one');
});

cleanTest('--json reports a deploy that went through, in the order it happened', async () => {
  const { project, state } = await deployProject('deploy-success-report');

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner }),
  );

  assertEquals(done.code, 0, done.stdout);

  const { report } = JSON.parse(done.stdout) as { report: Record<string, unknown> };
  const data = envelope(done.stdout).result.data as Record<string, unknown>;

  assertEquals(Object.keys(report), [
    'tagPushes',
    'childExitCode',
    'deploy',
    'cleanupRemaining',
    'cleanupHelperComplete',
  ]);

  assertEquals(report.childExitCode, 0);
  assertEquals(report.deploy, data);
  assertEquals(report.cleanupRemaining, []);
  assertEquals(report.cleanupHelperComplete, true);

  assertEquals(Object.keys(data), [
    'environment',
    'ref',
    'commit',
    'version',
    'result',
    'exitCode',
    'tag',
  ]);
});

cleanTest('a failing script exits non-zero, tags its result and leaves no worktree', async () => {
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
  assertEquals(errorsOf(failed.stdout), [{ id: 'deploy_failed' }]);

  assertEquals(
    (await deployTags(state)).map(({ result }) => result),
    ['failed'],
  );

  assertEquals(await worktreeCount(project), 1);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
});

cleanTest('a timeout ends the script and its children and still pushes the tag', async () => {
  const { base, project, state } = await deployProject('deploy-timeout');
  const mark = join(base, 'pids');

  Deno.env.set('MARK', mark);

  try {
    const started = Date.now();
    const timedOut = await withState(state, () => deploy(project, 'slow', 'main'));

    assertEquals(timedOut.code, 124);
    assertEquals(errorsOf(timedOut.stdout), [{ id: 'operation_timeout' }]);
    assert(Date.now() - started < 8000, 'the script must not run on');
  } finally {
    Deno.env.delete('MARK');
  }

  assertEquals(
    (await deployTags(state)).map(({ result }) => result),
    ['timed_out'],
  );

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

cleanTest('cancelling ends the script, still pushes the tag and removes the worktree', async () => {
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
      ace({
        args: ['deploy', 'fails', 'main', '--json'],
        cwd: project,
        runner,
        signal: controller.signal,
      }),
    );

    await waiting;

    assertEquals(cancelled.code, 130);
    assertEquals(errorsOf(cancelled.stdout), [{ id: 'operation_cancelled' }]);
  } finally {
    Deno.env.delete('MARK');
  }

  assertEquals(
    (await deployTags(state)).map(({ result }) => result),
    ['cancelled'],
  );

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
    ace({
      args: ['deploy', 'homelab', 'main', '--json'],
      cwd: project,
      runner,
      signal: controller.signal,
    }),
  );

  await waiting;

  assertEquals(errorsOf(cancelled.stdout), [{ id: 'operation_cancelled' }]);
  assert(Date.now() - started < 8000, 'a running checkout must not hold the cancel up');

  // A checkout process that outlived the cancel would write the folder back: give it the time.
  await delay(300);

  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);
  assertEquals(await git(project, 'worktree', 'prune', '--dry-run', '--verbose'), '');
  assertEquals(await deployTags(state), []);
}

cleanTest('cancelling during the checkout leaves no folder, without any hook', async () => {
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

cleanTest('cancelling during a post-checkout hook leaves no folder', async () => {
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

cleanTest('a process the script leaves behind does not hold the deploy up', async () => {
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

cleanTest('the script path and files resolve from the repository it declares', async () => {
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
    ace({ args: ['deploy', 'api', 'main'], cwd: root, runner: capturing }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertStringIncludes(output.stdout, 'api:from-repository');
});

cleanTest('run from a named workspace, a deploy is still of the primary checkout', async () => {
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

cleanTest('deploy takes no workspace: it is about the checkout', async () => {
  const { project, state } = await deployProject('deploy-workspace');

  const refused = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '-w', 'x', '--json'], cwd: project, runner }),
  );

  assertEquals(errorsOf(refused.stdout), [{ id: 'arguments_invalid' }]);
});

// ── plan deploy ───────────────────────────────────────────────────────────

const plan = (project: string, ...args: string[]) =>
  ace({ args: ['plan', 'deploy', ...args], cwd: project, runner });

cleanTest('plan deploy says what would run, fetches nothing and runs nothing', async () => {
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
  assertEquals(await deployTags(state), []);
  assertEquals(await worktreeCount(project), 1);

  const human = await withState(state, () => plan(project, 'homelab', 'main'));

  assertStringIncludes(human.stdout, 'scripts/deploy.sh');
  assertStringIncludes(human.stdout, 'as of the last fetch');
  assertStringIncludes(human.stdout, 'DEPLOY_SECRET');
  assertEquals(human.stdout.includes(sentinel), false);
  assertEquals(planned.stdout.includes(sentinel), false);
  assertEquals(planned.stderr.includes(sentinel), false);
});

cleanTest('plan deploy reports every failed check, not the first one', async () => {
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
    { id: 'deploy_tree_dirty' },
    { id: 'deploy_branch_differs' },
    { id: 'deploy_environment_file_missing', file: '.env.deploy' },
  ]);

  assertEquals(parsed.report.plan.ready, false);

  const human = await withState(state, () => plan(project, 'homelab', 'main'));

  assertStringIncludes(human.stdout, 'deploy_tree_dirty');
  assertStringIncludes(human.stdout, '?? new.txt');
  assertStringIncludes(human.stdout, 'deploy_branch_differs');
  assertStringIncludes(human.stdout, 'as of the last fetch');
});

cleanTest('plan deploy of an unknown environment still checks the rest', async () => {
  const { project, state } = await deployProject('deploy-plan-unknown');

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const planned = await withState(state, () => plan(project, 'nowhere', 'nope', '--json'));

  assertEquals(errorsOf(planned.stdout), [
    { id: 'deploy_environment_unknown' },
    { id: 'deploy_tree_dirty' },
    { id: 'deploy_ref_unresolved' },
  ]);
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

cleanTest('a deploy has exactly one of script and argv', () => {
  assertEquals(referenceErrors({ script: 'a.sh' }), []);
  assertEquals(referenceErrors({ argv: ['a'] }), []);
  assertEquals(referenceErrors({}), ['deploy_command_invalid']);
  assertEquals(referenceErrors({ script: 'a.sh', argv: ['a'] }), ['deploy_command_invalid']);
});

cleanTest('a deploy script is a relative path without .. segments', () => {
  for (const script of ['/abs/t.sh', 'bin/../t.sh', '../t.sh']) {
    assertEquals(referenceErrors({ script }), ['deploy_command_invalid'], script);
  }
});

cleanTest('a deploy names a declared repository', () => {
  assertEquals(referenceErrors({ script: 'a.sh', repository: 'nope' }), ['repository_unknown']);
});

cleanTest('environment names are slugs', () => {
  for (const name of ['Prod', '1prod', 'pro_d', 'a b', '']) {
    assertEquals(parseDeploy({ [name]: { script: 'a.sh' } }).success, false, name);
  }

  assertEquals(parseDeploy({ 'home-lab2': { script: 'a.sh' } }).success, true);
});

cleanTest('timeoutSeconds defaults to 3600 and stays within 1 to 86400', () => {
  const parsed = parseDeploy({ homelab: { script: 'a.sh' } });

  assert(parsed.success);
  assertEquals(parsed.data.deploy.homelab.timeoutSeconds, 3600);

  for (const timeoutSeconds of [0, -1, 1.5, 86401]) {
    assertEquals(parseDeploy({ homelab: { script: 'a.sh', timeoutSeconds } }).success, false);
  }

  assertEquals(parseDeploy({ homelab: { script: 'a.sh', timeoutSeconds: 86400 } }).success, true);
});

cleanTest('an unknown key in a deploy is refused', () => {
  assertEquals(parseDeploy({ homelab: { script: 'a.sh', host: 'x' } }).success, false);
});

cleanTest('a deploy environment file cannot escape its folder', async () => {
  const { project } = await createProject('deploy-escape', [
    'deploy: { homelab: { script: a.sh, environmentFiles: [../outside] } }',
  ]);

  const refused = await ace({ args: ['deploys', '--json'], cwd: project, runner });

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_environment_path_invalid' }]);
});

// Deno's code cache would be a file in the temporary folder that outlives every run.
cleanTest('the compiled binary is built without a code cache', async () => {
  const source = dirname(dirname(fromFileUrl(import.meta.url)));
  const { tasks } = JSON.parse(await Deno.readTextFile(join(source, 'deno.json')));

  assertStringIncludes(tasks.compile, '--no-code-cache');
});

cleanTest('help names the deploy commands', async () => {
  const { stdout } = await ace({ args: ['help'], cwd: testRoot, runner });

  assertStringIncludes(stdout, 'deploy <environment> <version|branch> [-- args...]');
  assertStringIncludes(stdout, 'plan deploy <environment> <version|branch>');
  assertStringIncludes(stdout, 'deploys [environment]');
});

// ── repairs: each test holds one reported failure ─────────────────────────

cleanTest('a loader variable in any case is refused by name, before anything runs', async () => {
  const { project, state } = await deployProject('deploy-loader-case');

  for (const name of ['ld_foo', 'Ld_Foo', 'dyld_library_path']) {
    Deno.env.set(name, sentinel);

    try {
      const refused = await withState(state, () => deploy(project, 'homelab', 'main'));
      const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

      assertEquals(refused.code, 3);
      assertEquals(errorsOf(refused.stdout), [
        { id: 'deploy_environment_refused', variable: name },
      ]);

      assertEquals(refused.stdout.includes(sentinel), false);
      assertEquals(planned.code, 3);
      assertEquals(errorsOf(planned.stdout), [
        { id: 'deploy_environment_refused', variable: name },
      ]);

      assertEquals(planned.stdout.includes(sentinel), false);
    } finally {
      Deno.env.delete(name);
    }
  }

  assertEquals(await deployTags(state), []);
  assertEquals(await worktreesLeft(state), []);
});

cleanTest('only what the runtime refuses is refused: a blank value passes', async () => {
  const { project, state } = await deployProject('deploy-loader-blank');

  await Deno.writeTextFile(join(project, '.env.deploy'), 'ld_blank="  "\nLDFOO=x\n');

  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
});

cleanTest('cleanup leaves the registration of a worktree Ace does not own', async () => {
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

cleanTest('plan deploy reports a missing file as well as an unresolved ref', async () => {
  const { project, state } = await deployProject('deploy-plan-no-commit');

  await Deno.remove(join(project, '.env.deploy'));

  const planned = await withState(state, () => plan(project, 'homelab', 'nosuch', '--json'));

  assertEquals(planned.code, 3);

  assertEquals(errorsOf(planned.stdout), [
    { id: 'deploy_ref_unresolved' },
    { id: 'deploy_environment_file_missing', file: '.env.deploy' },
  ]);
});

cleanTest('a worktree the script locked is still removed', async () => {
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

cleanTest('a working folder missing at the commit is refused in plan and deploy', async () => {
  const { project, state } = await deployProject('deploy-folder');
  const folder = join(project, 'app');

  await Deno.mkdir(folder);
  await git(project, 'mv', 'ace.yaml', 'compose.yaml', 'app');
  await git(project, 'commit', '-q', '-m', 'moved');
  await git(project, 'push', '-q', 'origin', 'main');

  const planned = await withState(state, () => plan(folder, 'plain', 'v1.0', '--json'));
  const refused = await withState(state, () => deploy(folder, 'plain', 'v1.0'));

  assertEquals(planned.code, 3);
  assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_folder_missing', folder: 'app' }]);
  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_folder_missing', folder: 'app' }]);
  assertEquals(await deployTags(state), []);
  assertEquals(await worktreesLeft(state), []);
});

cleanTest('a repository path that is not itself a Git root is refused', async () => {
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
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_repository_missing' }]);
  assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_repository_missing' }]);
  assertEquals(await deployTags(state), []);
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

cleanTest('a closed terminal cancels a deploy', async () => {
  const { base, project, state } = await deployProject('deploy-hangup');
  const mark = join(base, 'running');

  await executable(
    join(project, 'scripts', 'fails.sh'),
    `#!/bin/sh\necho "$$" > ${mark}\nsleep 30 &\necho "$!" >> ${mark}\nwait`,
  );

  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'long');
  await git(project, 'push', '-q', 'origin', 'main');

  const child = spawnAce(project, ['deploy', 'fails', 'main'], {
    XDG_STATE_HOME: state,
    TMPDIR: temporaryFolder(state),
  });

  await waitForText(mark);
  child.kill('SIGHUP');

  const { code } = await child.output();

  assertEquals(code, 130);
  assertEquals(
    (await deployTags(state)).map(({ result }) => result),
    ['cancelled'],
  );

  assertEquals(await worktreesLeft(state), []);
  assertEquals(await alive(mark), []);
});

cleanTest('a closed terminal ends any other command the way the system does', async () => {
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

// Tags sort by time, and every deploy in a test has its own second.
async function deployedCommit(state: string): Promise<string | undefined> {
  return (await deployTags(state)).at(-1)?.commit;
}

cleanTest('an unpushed HEAD is refused, not read as the default branch of origin', async () => {
  const { project, state } = await pushedHistory('deploy-head-local');

  await git(project, 'checkout', '-q', '-b', 'feat');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local');

  const refused = await withState(state, () => deploy(project, 'homelab', 'HEAD'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);
  assertEquals(await deployTags(state), []);

  const planned = await withState(state, () => plan(project, 'homelab', 'HEAD', '--json'));

  assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_commit_unpublished' }]);
});

cleanTest('a pushed HEAD deploys that commit, on any branch and detached', async () => {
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

cleanTest(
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
    assertEquals(errorsOf(named.stdout), [{ id: 'deploy_commit_unpublished' }]);

    const bySha = await withState(state, () => deploy(project, 'homelab', commit));

    assertEquals(errorsOf(bySha.stdout), [{ id: 'deploy_commit_unpublished' }]);

    await git(project, 'branch', '-q', '-D', 'gone');

    const noBranch = await withState(state, () => deploy(project, 'homelab', 'gone'));

    assertEquals(errorsOf(noBranch.stdout), [{ id: 'deploy_ref_unresolved' }]);
    assertEquals(await deployTags(state), []);
  },
);

cleanTest('a tag origin has at another commit is refused, in either form of the name', async () => {
  const { base, project, origin, state } = await deployProject('deploy-tag-moved');

  await retagOnOrigin(base, origin, 'v1.0');

  for (const ref of ['v1.0', 'refs/tags/v1.0']) {
    const refused = await withState(state, () => deploy(project, 'homelab', ref));

    assertEquals(refused.code, 3);
    assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_tag_differs' }]);
  }

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'v1.0'], cwd: project, runner }),
  );

  assertStringIncludes(human.stdout, 'deploy_tag_differs');
  assertStringIncludes(human.stdout, 'git fetch origin tag');
  assertEquals(await deployTags(state), []);
});

cleanTest('an annotated tag is compared by the commit it holds', async () => {
  const { base, project, origin, state } = await deployProject('deploy-tag-annotated');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await git(project, 'tag', '-a', '-m', 'release', 'v2.0');
  await git(project, 'push', '-q', 'origin', 'refs/tags/v2.0');

  const done = await withState(state, () => deploy(project, 'homelab', 'v2.0'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await deployedCommit(state), commit);

  await retagOnOrigin(base, origin, 'v2.0', '-a', '-m', 'moved');

  const refused = await withState(state, () => deploy(project, 'homelab', 'v2.0'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_tag_differs' }]);
});

cleanTest('a tag on origin publishes a commit no branch holds', async () => {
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

cleanTest('a commit under a tag of origin is published, by sha and by revision', async () => {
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

cleanTest('a local tag on a pushed commit still deploys', async () => {
  const { project, state } = await deployProject('deploy-tag-local');

  await git(project, 'tag', 'mine');

  assertEquals((await withState(state, () => deploy(project, 'homelab', 'mine'))).code, 0);
});

cleanTest('tags that cannot be read from origin refuse like a failed fetch', async () => {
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
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_fetch_failed' }]);
  assertStringIncludes(refused.stdout, 'tags refused');
  assertEquals(await deployTags(state), []);
});

cleanTest('a plan cannot confirm a local tag: it says so, and deploy decides', async () => {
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

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);

  await git(project, 'push', '-q', 'origin', 'refs/tags/v5.0');

  assertEquals((await withState(state, () => deploy(project, 'homelab', 'v5.0'))).code, 0);
});

cleanTest('a plan of a commit on an origin branch has no note', async () => {
  const { project, state } = await deployProject('deploy-plan-no-note');
  const planned = await withState(state, () => plan(project, 'homelab', 'v1.0', '--json'));
  const check = planData(planned.stdout).checks.find(({ name }) => name === 'commit is on origin');

  assertEquals(check, { name: 'commit is on origin', error: null });
});

cleanTest('revision syntax resolves as a commit and has to be published', async () => {
  const { project, state } = await pushedHistory('deploy-revision');
  const older = await git(project, 'rev-parse', 'HEAD~1');

  for (const ref of ['HEAD~1', 'main~1', 'main^', 'v1.0^0']) {
    const done = await withState(state, () => deploy(project, 'homelab', ref));

    assertEquals(done.code, 0, `${ref} ${done.stdout}`);
    assertEquals(await deployedCommit(state), older);
  }

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'local');

  const refused = await withState(state, () => deploy(project, 'homelab', 'HEAD^0'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_commit_unpublished' }]);

  for (const ref of ['main~9', 'a..b']) {
    const missing = await withState(state, () => plan(project, 'homelab', ref, '--json'));

    assertEquals(errorsOf(missing.stdout), [{ id: 'deploy_ref_unresolved' }], ref);
  }
});

// Both commands refuse the same way, before anything is pushed.
async function assertEnvironmentRefused(
  project: string,
  state: string,
  error: { id: string; [parameter: string]: string },
) {
  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  assertEquals(planned.code, 3);
  assertEquals(errorsOf(planned.stdout), [error]);

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [error]);
  assertEquals(await deployTags(state), []);

  return refused;
}

cleanTest('an environment file that is a folder is refused by name', async () => {
  const { project, state } = await deployProject('deploy-env-folder');

  await Deno.remove(join(project, '.env.deploy'));
  await Deno.mkdir(join(project, '.env.deploy'));

  await assertEnvironmentRefused(project, state, {
    id: 'deploy_environment_file_unreadable',
    file: '.env.deploy',
  });
});

cleanTest('an unreadable environment file is not called malformed', async () => {
  const { project, state } = await deployProject('deploy-env-mode');

  await Deno.chmod(join(project, '.env.deploy'), 0o000);

  await assertEnvironmentRefused(project, state, {
    id: 'deploy_environment_file_unreadable',
    file: '.env.deploy',
  });

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(human.stdout, '.env.deploy cannot be read');
  assertEquals(human.stdout.includes('malformed'), false);
});

cleanTest('a value holding NUL is refused by variable name, without the value', async () => {
  const { project, state } = await deployProject('deploy-env-nul');

  await Deno.writeTextFile(join(project, '.env.deploy'), `HOLDS_NUL=a\0${sentinel}\n`);

  const refused = await assertEnvironmentRefused(project, state, {
    id: 'deploy_environment_value_refused',
    variable: 'HOLDS_NUL',
  });

  assertEquals(refused.stdout.includes(sentinel), false);
  assertEquals(refused.stderr.includes(sentinel), false);
});

cleanTest('a task environment file that is a folder is an identifier, not a crash', async () => {
  const { base } = await deployProject('deploy-env-loader');

  assertEquals(await resultOf(() => loadEnvironmentFiles([base])), {
    success: false,
    errors: [{ id: 'environment_file_unreadable' }],
  });
});

cleanTest('cleanup_incomplete names the worktree left behind', () => {
  const path = '/tmp/ace-deploy-one/one';

  const failedDeploy: Envelope = {
    schemaVersion: 2,
    invocationId: 'one',
    projectId: 'shop',
    workspace: null,
    operation: 'Deploys.Run',
    result: { success: false, errors: [{ id: 'deploy_failed' }, { id: 'cleanup_incomplete' }] },
    report: { cleanupComplete: false, worktree: path },
  };

  assertStringIncludes(renderEnvelope(failedDeploy, false), path);
});

// ── the deploy tag ────────────────────────────────────────────────────────

const atSecond = (second: number) => () => new Date(Date.UTC(2026, 9, 31, 5, 8, second));

// Long enough for the test to end it, and proof of having started once `mark` exists.
const heldScript = (mark: string) => `#!/bin/sh\necho on > ${mark}\nsleep 30 &\nwait`;

async function replaceScript(project: string, text: string): Promise<void> {
  await executable(join(project, 'scripts', 'fails.sh'), text);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'script');
  await git(project, 'push', '-q', 'origin', 'main');
}

async function refusePushes(origin: string): Promise<void> {
  await git(origin, 'config', 'core.hooksPath', join(origin, 'hooks'));
  await executable(
    join(origin, 'hooks', 'pre-receive'),
    '#!/bin/sh\necho refused-here >&2\nexit 1',
  );
}

// Cancels a deploy once `mark` shows the script is running.
async function cancelOnce(state: string, project: string, mark: string) {
  const controller = new AbortController();

  const waiting = waitForText(mark).then(() => {
    controller.abort();
  });

  const done = await withState(state, () =>
    ace({
      args: ['deploy', 'fails', 'main', '--json'],
      cwd: project,
      runner,
      signal: controller.signal,
    }),
  );

  await waiting;

  return done;
}

cleanTest(
  'the tag names the environment, the start time and each of the four results',
  async () => {
    const { base, project, origin, state } = await deployProject('deploy-tag-names');
    const commit = await git(project, 'rev-parse', 'HEAD');

    const succeeded = await withState(state, () =>
      ace({
        args: ['deploy', 'homelab', 'main', '--json'],
        cwd: project,
        runner,
        now: atSecond(17),
      }),
    );

    const failed = await withState(state, () =>
      ace({ args: ['deploy', 'fails', 'main', '--json'], cwd: project, runner, now: atSecond(18) }),
    );

    assertEquals(succeeded.code, 0, succeeded.stdout);
    assertEquals(failed.code, 5);

    assertEquals(
      (envelope(succeeded.stdout).result.data as { tag: string }).tag,
      'deploy/homelab/20261031T050817Z-succeeded',
    );

    const mark = join(base, 'running');

    await replaceScript(project, heldScript(mark));

    await cancelOnce(state, project, mark);

    Deno.env.set('MARK', join(base, 'pids'));

    try {
      const timedOut = await withState(state, () =>
        ace({
          args: ['deploy', 'slow', 'main', '--json'],
          cwd: project,
          runner,
          now: atSecond(40),
        }),
      );

      assertEquals(timedOut.code, 124);
    } finally {
      Deno.env.delete('MARK');
    }

    const tags = await deployTags(state);

    assertEquals(tags.map(({ tag }) => tag.replace(/\d{8}T\d{6}Z/, 'TIME')).sort(), [
      'deploy/fails/TIME-cancelled',
      'deploy/fails/TIME-failed',
      'deploy/homelab/TIME-succeeded',
      'deploy/slow/TIME-timed_out',
    ]);

    assertEquals(tags.find(({ tag }) => tag.includes('homelab'))?.commit, commit);

    const [{ tag: first }] = tags.filter(({ tag }) => tag.includes('homelab'));

    // Lightweight: the ref is the commit itself, not a tag object.
    assertEquals(await git(origin, 'cat-file', '-t', `refs/tags/${first}`), 'commit');
  },
);

cleanTest('a deploy creates no local tag and writes nothing under XDG_STATE_HOME', async () => {
  const { project, state } = await deployProject('deploy-no-local');
  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals((await deployTags(state)).length, 1);
  assertEquals(await git(project, 'tag', '--list', 'deploy/*'), '');
  assertEquals(await Deno.stat(state).catch(() => null), null);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await git(project, 'status', '--porcelain'), '');
});

cleanTest('a deploy pushes that one tag, even with push.followTags set', async () => {
  const { project, state, origin } = await deployProject('deploy-only-tag');

  await git(project, 'config', 'push.followTags', 'true');
  await git(project, 'tag', '-a', '-m', 'unpushed', 'v-local');

  const before = await git(origin, 'for-each-ref', '--format=%(refname)');
  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);

  const [{ tag }] = await deployTags(state);

  assertEquals(
    await git(origin, 'for-each-ref', '--format=%(refname)'),
    [...before.split('\n'), `refs/tags/${tag}`].sort().join('\n'),
  );
});

cleanTest('a refusal pushes nothing', async () => {
  const { project, state } = await deployProject('deploy-refusal-no-tag');

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(await deployTags(state), []);
});

cleanTest('a push the remote refuses is deploy_tag_push_failed, with the command', async () => {
  const { project, origin, state } = await deployProject('deploy-push-refused');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await refusePushes(origin);

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner, now: atSecond(9) }),
  );

  const parsed = envelope(done.stdout) as ReturnType<typeof envelope> & {
    report: { deploy: { result: string }; tagPush: { tag: string; command: string } };
  };

  const tag = 'deploy/homelab/20261031T050809Z-succeeded';

  assertEquals(done.code, 7);
  assertEquals(parsed.result.errors, [{ id: 'deploy_tag_push_failed' }]);
  assertEquals(parsed.report.deploy.result, 'succeeded');
  assertEquals(parsed.report.tagPush.tag, tag);

  assertEquals(
    parsed.report.tagPush.command,
    `git -C ${project} push origin ${commit}:refs/tags/${tag}`,
  );

  assertEquals(await worktreesLeft(state), []);

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertEquals(human.code, 7);
  assertStringIncludes(human.stdout, 'deploy_tag_push_failed');
  assertStringIncludes(human.stdout, `push origin ${commit}:refs/tags/deploy/homelab/`);
  assertStringIncludes(human.stdout, 'refused-here');
  assertEquals(human.stdout.includes(sentinel), false);
});

cleanTest('a failed script keeps its exit code when the push fails too', async () => {
  const { project, origin, state } = await deployProject('deploy-push-and-script');

  await refusePushes(origin);

  const failed = await withState(state, () =>
    ace({ args: ['deploy', 'fails', 'main', '--json'], cwd: project, runner }),
  );

  const parsed = envelope(failed.stdout) as ReturnType<typeof envelope> & {
    report: { childExitCode: number };
  };

  assertEquals(failed.code, 5);
  assertEquals(parsed.result.errors, [{ id: 'deploy_failed' }, { id: 'deploy_tag_push_failed' }]);
  assertEquals(parsed.report.childExitCode, 7);

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'fails', 'main'], cwd: project, runner }),
  );

  assertEquals(human.code, 5);
  assertStringIncludes(human.stdout, 'deploy_failed');
  assertStringIncludes(human.stdout, 'deploy_tag_push_failed');
  assertStringIncludes(human.stdout, 'refused-here');
});

cleanTest('a cancelled or timed out deploy keeps 130 or 124 when the push fails', async () => {
  const { base, project, origin, state } = await deployProject('deploy-push-interrupted');
  const mark = join(base, 'running');

  await replaceScript(project, heldScript(mark));
  await refusePushes(origin);

  const cancelled = await cancelOnce(state, project, mark);

  assertEquals(cancelled.code, 130);
  assertEquals(errorsOf(cancelled.stdout), [
    { id: 'operation_cancelled' },
    { id: 'deploy_tag_push_failed' },
  ]);

  Deno.env.set('MARK', join(base, 'pids'));

  try {
    const timedOut = await withState(state, () => deploy(project, 'slow', 'main'));

    assertEquals(timedOut.code, 124);
    assertEquals(errorsOf(timedOut.stdout), [
      { id: 'operation_timeout' },
      { id: 'deploy_tag_push_failed' },
    ]);
  } finally {
    Deno.env.delete('MARK');
  }
});

cleanTest('the push failure has an exit code of its own, below every other failure', () => {
  const failure = (...errors: string[]) => fail(...errors);

  assertEquals(exitCode(failure('deploy_tag_push_failed')), 7);
  assertEquals(exitCode(failure('deploy_failed', 'deploy_tag_push_failed')), 5);
  assertEquals(exitCode(failure('operation_cancelled', 'deploy_tag_push_failed')), 130);
  assertEquals(exitCode(failure('operation_timeout', 'deploy_tag_push_failed')), 124);
  assertEquals(exitCode(failure('deploy_tag_push_failed', 'cleanup_incomplete')), 6);
});

// A hook's stdout reaches `git push --porcelain` stdout, ahead of Git's own lines.
const hookBanner = (project: string, text: string) =>
  executable(join(project, '.git', 'hooks', 'pre-push'), `#!/bin/sh\n${text}`);

cleanTest('a hook banner starting with = gives a normal deploy and the tag on origin', async () => {
  const { project, state } = await deployProject('deploy-hook-banner');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await hookBanner(project, 'echo "=== pre-push checks ok ==="');

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner, now: atSecond(5) }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertEquals(errorsOf(done.stdout), []);

  assertEquals(await deployTags(state), [
    { tag: 'deploy/homelab/20261031T050805Z-succeeded', commit, result: 'succeeded' },
  ]);
});

cleanTest('a hook printing a ref line of its own is not read as a collision', async () => {
  const { project, state } = await deployProject('deploy-hook-forged');

  await hookBanner(
    project,
    [
      'read -r local commit remote rest',
      'echo "To nowhere"',
      `printf '=\\t%s:%s\\t[up to date]\\n' "$commit" "$remote"`,
    ].join('\n'),
  );

  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals((await deployTags(state)).length, 1);
});

cleanTest('the same commit in the same second still fails behind a hook banner', async () => {
  const { project, state } = await deployProject('deploy-hook-collision');

  await hookBanner(project, 'echo "=== pre-push checks ok ==="');

  const twice = () =>
    withState(state, () =>
      ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner, now: atSecond(5) }),
    );

  const first = await twice();
  const second = await twice();

  assertEquals(first.code, 0, first.stdout);
  assertEquals(second.code, 7);
  assertStringIncludes(second.stdout, 'already has');
  assertEquals((await deployTags(state)).length, 1);
});

cleanTest('a refused push reports the refusal of Git, not a hook line like one', async () => {
  const { project, origin, state } = await deployProject('deploy-hook-refusal');

  await refusePushes(origin);
  await hookBanner(project, 'echo "! pre-push banner"');

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertEquals(done.code, 7);
  assertStringIncludes(done.stdout, '[remote rejected]');
  assertEquals(done.stdout.includes('pre-push banner'), false);
});

cleanTest('a second deploy of the same commit in the same second is a failed push', async () => {
  const { project, state } = await deployProject('deploy-tag-collision-same');

  const twice = () =>
    withState(state, () =>
      ace({
        args: ['deploy', 'homelab', 'main', '--json'],
        cwd: project,
        runner,
        now: atSecond(5),
      }),
    );

  const first = await twice();
  const pushed = await deployTags(state);
  const second = await twice();

  assertEquals(first.code, 0, first.stdout);
  assertEquals(second.code, 7);
  assertEquals(errorsOf(second.stdout), [{ id: 'deploy_tag_push_failed' }]);
  assertEquals(await deployTags(state), pushed);
  assertEquals(pushed.length, 1);

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner, now: atSecond(5) }),
  );

  assertEquals(human.code, 7);
  assertStringIncludes(human.stdout, 'already has');
});

cleanTest('a second deploy of another commit in the same second does not force', async () => {
  const { project, state } = await deployProject('deploy-tag-collision-other');

  const twice = () =>
    withState(state, () =>
      ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner, now: atSecond(5) }),
    );

  const first = await twice();
  const pushed = await deployTags(state);

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'two');
  await git(project, 'push', '-q', 'origin', 'main');

  const second = await twice();

  assertEquals(first.code, 0, first.stdout);
  assertEquals(second.code, 7);
  assertStringIncludes(second.stdout, 'deploy_tag_push_failed');
  // Git's refusal itself, which a porcelain push reports on stdout.
  assertStringIncludes(second.stdout, 'already exists');
  assertEquals(await deployTags(state), pushed);
});

cleanTest('the tag holds the time the script started, not the time it ended', async () => {
  const { base, project, state } = await deployProject('deploy-tag-start-time');
  const mark = join(base, 'started');

  await replaceScript(project, `#!/bin/sh\necho on > ${mark}`);

  const beforeOrAfter = () => {
    const ran = Array.from(Deno.readDirSync(base)).some(({ name }) => name === 'started');

    return new Date(Date.UTC(2026, 9, 31, ran ? 6 : 5, 8, 17));
  };

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'fails', 'main'], cwd: project, runner, now: beforeOrAfter }),
  );

  assertEquals(done.code, 0, done.stdout);

  assertEquals(
    (await deployTags(state)).map(({ tag }) => tag),
    ['deploy/fails/20261031T050817Z-succeeded'],
  );
});

cleanTest('a cancel after the worktree and before the script pushes nothing', async () => {
  const { base, project, state } = await deployProject('deploy-cancel-before-script');
  const mark = join(base, 'ran');
  const controller = new AbortController();

  await replaceScript(project, `#!/bin/sh\necho on > ${mark}`);

  const cancelling: ProcessRunner = {
    run: async (request) => {
      const answer = await runner.run(request);

      if (request.argv.includes('worktree') && request.argv.includes('add')) {
        controller.abort();
      }

      return answer;
    },
  };

  const cancelled = await withState(state, () =>
    ace({
      args: ['deploy', 'fails', 'main', '--json'],
      cwd: project,
      runner: cancelling,
      signal: controller.signal,
    }),
  );

  assertEquals(cancelled.code, 130);
  assertEquals(errorsOf(cancelled.stdout), [{ id: 'operation_cancelled' }]);
  assertEquals(await deployTags(state), []);
  assertEquals(await Deno.stat(mark).catch(() => null), null);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);
});

cleanTest('the push and the history read have a deadline and never prompt', async () => {
  const { project, state } = await deployProject('deploy-request');
  const requests: ProcessRequest[] = [];

  const recording: ProcessRunner = {
    run: (request) => {
      requests.push(request);

      return runner.run(request);
    },
  };

  const controller = new AbortController();
  const mark = join(project, '..', 'running');

  await replaceScript(project, heldScript(mark));

  const waiting = waitForText(mark).then(() => {
    controller.abort();
  });

  await withState(state, () =>
    ace({
      args: ['deploy', 'fails', 'main', '--json'],
      cwd: project,
      runner: recording,
      signal: controller.signal,
    }),
  );

  await waiting;
  await withState(state, () =>
    ace({ args: ['deploys', 'fails'], cwd: project, runner: recording }),
  );

  const push = requests.find(({ argv }) => argv.includes('push'));

  const read = requests.find(
    ({ argv }) => argv.includes('ls-remote') && argv.includes('refs/tags/deploy/*'),
  );

  assertEquals(push?.timeoutMs, 120000);
  assertEquals(push?.signal.aborted, false);
  assertEquals(push?.group, true);
  assertEquals(push?.env.GIT_TERMINAL_PROMPT, '0');
  assertEquals(push?.cwd, project);
  assertEquals(read?.timeoutMs, 120000);
  assertEquals(read?.env.GIT_TERMINAL_PROMPT, '0');
});

cleanTest('a second Ctrl-C abandons the push and says how to finish it', async () => {
  const { base, project, state } = await deployProject('deploy-second-cancel');
  const running = join(base, 'running');
  const pushing = join(base, 'pushing');

  await replaceScript(project, heldScript(running));
  await executable(join(project, '.git', 'hooks', 'pre-push'), heldScript(pushing));
  await git(project, 'config', 'core.hooksPath', '.git/hooks');

  const child = spawnAce(project, ['deploy', 'fails', 'main'], {
    XDG_STATE_HOME: state,
    TMPDIR: temporaryFolder(state),
  });

  await waitForText(running);
  child.kill('SIGINT');
  await waitForText(pushing);

  const started = Date.now();

  child.kill('SIGINT');

  const { code, stdout } = await child.output();
  const printed = new TextDecoder().decode(stdout);

  assertEquals(code, 130);
  assert(Date.now() - started < 15000, 'the push must stop at the second signal');
  assertStringIncludes(printed, 'deploy_tag_push_failed');
  assertStringIncludes(printed, ':refs/tags/deploy/fails/');
  assertStringIncludes(printed, 'The push was abandoned at the second cancel.');
  assertEquals(await deployTags(state), []);
  assertEquals(await worktreesLeft(state), []);
});

// Git that never answers, as the deadline leaves it: nothing on stderr and no exit code.
const hungOn = (command: string): ProcessRunner => ({
  run: (request) =>
    request.argv.includes(command)
      ? Promise.resolve(outcome({ exitCode: null, timedOut: true }))
      : runner.run(request),
});

cleanTest('a push that hits its deadline says so and keeps the command', async () => {
  const { project, state } = await deployProject('deploy-push-deadline');

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner: hungOn('push') }),
  );

  assertEquals(human.code, 7);
  assertStringIncludes(human.stdout, 'deploy_tag_push_failed');
  assertStringIncludes(human.stdout, ':refs/tags/deploy/homelab/');
  assertStringIncludes(human.stdout, 'The push hit its deadline of 120 seconds.');

  // Said before the push, so a wait on the SSH agent's approval is not mistaken for a hang.
  assertStringIncludes(human.stderr, 'Pushing the deploy tag deploy/homelab/');
  assertStringIncludes(human.stderr, 'approve the SSH key if your agent asks');

  const parsed = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: hungOn('push') }),
  );

  const { report } = envelope(parsed.stdout) as unknown as {
    report: { tagPush: { reason: string; stderr: string } };
  };

  assertEquals(report.tagPush.reason, 'The push hit its deadline of 120 seconds.');
  assertEquals(report.tagPush.stderr, '');
  assertEquals(parsed.stderr.includes('Pushing the deploy tag'), false);
});

cleanTest('a Git refusal of the push gives no reason of its own', async () => {
  const { project, origin, state } = await deployProject('deploy-push-no-reason');

  await refusePushes(origin);

  const parsed = await withState(state, () => deploy(project, 'homelab', 'main'));

  const { report } = envelope(parsed.stdout) as unknown as {
    report: { tagPush: Record<string, unknown> };
  };

  assertEquals('reason' in report.tagPush, false);
});

// ── Ace's own output goes away ────────────────────────────────────────────

// Prints a line so the test can close the output, waits for that, prints plenty more on both
// streams, which only a drained pipe lets through, and leaves a mark that it reached its end.
function chattyScript(released: string, finished: string, end: number): string {
  return [
    '#!/bin/sh',
    'echo one',
    'echo one >&2',
    'turns=0',
    `until [ -e ${released} ] || [ "$turns" -ge 1500 ]; do`,
    '  sleep 0.02',
    '  turns=$((turns + 1))',
    'done',
    'i=0',
    'while [ "$i" -lt 2000 ]; do',
    '  echo "line $i of a script that goes on printing for a good while yet"',
    '  echo "line $i of a script that goes on printing for a good while yet" >&2',
    '  i=$((i + 1))',
    'done',
    `echo end > ${finished}`,
    `exit ${end}`,
  ].join('\n');
}

// Waits for the first bytes of the stream that goes away, closes it and hands back the other.
async function closeOne(child: Deno.ChildProcess, closed: 'stdout' | 'stderr') {
  const reader = child[closed].getReader();

  await reader.read();
  await reader.cancel();

  return closed === 'stdout' ? child.stderr : child.stdout;
}

for (const [closed, end, code, result] of [
  ['stdout', 0, 0, 'succeeded'],
  ['stderr', 0, 0, 'succeeded'],
  ['stdout', 7, 5, 'failed'],
] as const) {
  cleanTest(`a closed ${closed} leaves a ${result} deploy to its tag and cleanup`, async () => {
    const { base, project, state } = await deployProject(`deploy-closed-${closed}-${end}`);
    const released = join(base, 'released');
    const finished = join(base, 'finished');

    await replaceScript(project, chattyScript(released, finished, end));

    const child = spawnAce(project, ['deploy', 'fails', 'main'], {
      XDG_STATE_HOME: state,
      TMPDIR: temporaryFolder(state),
    });

    const other = new Response(await closeOne(child, closed)).text();

    await Deno.writeTextFile(released, 'go');

    const status = await child.status;
    const printed = await other;

    assertEquals(status.code, code, printed);
    assertEquals(printed.includes('Uncaught'), false, printed);
    assertEquals(await waitForText(finished), 'end');
    assertEquals(
      (await deployTags(state)).map((tag) => tag.result),
      [result],
    );

    assertEquals(await worktreesLeft(state), []);
    assertEquals(await worktreeCount(project), 1);
  });
}

// ── the version and the published check ───────────────────────────────────

cleanTest('a deploy tag is never the version', async () => {
  const { project, state } = await deployProject('deploy-version');

  await git(project, 'commit', '-q', '--allow-empty', '-m', 'two');
  await git(project, 'push', '-q', 'origin', 'main');

  const sha = (await git(project, 'rev-parse', '--short=7', 'HEAD')).slice(0, 7);

  await withState(state, () => deploy(project, 'homelab', 'main'));

  // The fetch of the second deploy brings the first deploy's tag in as a local tag.
  const again = await withState(state, () => deploy(project, 'homelab', 'main'));

  assert((await git(project, 'tag', '--list', 'deploy/*')) !== '');

  const { version } = envelope(again.stdout).result.data as { version: string };

  assertEquals(version.startsWith('v1.0-1-g'), true, version);
  assertStringIncludes(version, sha);

  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  assertEquals(planData(planned.stdout).ready, true);
  assertEquals((envelope(planned.stdout).result.data as { version: string }).version, version);
});

cleanTest('a deploy tag does not publish a commit from a deleted branch', async () => {
  const { project, origin, state } = await deployProject('deploy-tag-not-publishing');

  await git(project, 'checkout', '-q', '-b', 'gone');
  await git(project, 'commit', '-q', '--allow-empty', '-m', 'only on gone');
  await git(project, 'push', '-q', 'origin', 'gone');

  const commit = await git(project, 'rev-parse', 'HEAD');
  const done = await withState(state, () => deploy(project, 'homelab', 'gone'));

  assertEquals(done.code, 0, done.stdout);

  const [{ tag }] = await deployTags(state);

  await git(project, 'checkout', '-q', 'main');
  await git(origin, 'update-ref', '-d', 'refs/heads/gone');

  const bySha = await withState(state, () => deploy(project, 'homelab', commit));

  assertEquals(errorsOf(bySha.stdout), [{ id: 'deploy_commit_unpublished' }]);

  // The fetch above brought the tag in, so the plan sees it as a local tag and still says no.
  await git(project, 'fetch', '-q', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);

  const planned = await withState(state, () => plan(project, 'homelab', commit, '--json'));

  assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_commit_unpublished' }]);

  const byTag = await withState(state, () => deploy(project, 'homelab', tag));

  assertEquals(errorsOf(byTag.stdout), [{ id: 'deploy_commit_unpublished' }]);
});

cleanTest('a deploy tag used as the ref deploys when a branch of origin holds it', async () => {
  const { project, state } = await deployProject('deploy-tag-as-ref');

  await withState(state, () => deploy(project, 'homelab', 'main'));

  const [{ tag }] = await deployTags(state);

  await git(project, 'fetch', '-q', 'origin', `refs/tags/${tag}:refs/tags/${tag}`);

  const done = await withState(state, () => deploy(project, 'homelab', tag));

  assertEquals(done.code, 0, done.stdout);
});

// ── plan deploy ───────────────────────────────────────────────────────────

cleanTest('plan deploy shows the tag prefix and pushes nothing', async () => {
  const { project, state } = await deployProject('deploy-plan-prefix');
  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  assertEquals(
    (envelope(planned.stdout).result.data as { tagPrefix: string }).tagPrefix,
    'deploy/homelab/',
  );

  const human = await withState(state, () => plan(project, 'homelab', 'main'));

  assertStringIncludes(human.stdout, 'deploy/homelab/');
  assertEquals(await deployTags(state), []);
});

// ── the temporary folder ──────────────────────────────────────────────────

cleanTest('a temporary folder that cannot be made is a clear refusal', async () => {
  const { project, state } = await deployProject('deploy-temp-missing');

  await Deno.remove(temporaryFolder(state));

  const refused = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_temp_unavailable' }]);
  assertEquals(await deployTags(state), []);

  const human = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(human.stdout, 'TMPDIR');
});

// A mount that forbids running programs cannot be made in a test: the shell's answer stands in.
const noexecRunner: ProcessRunner = {
  run: async (request) => {
    const answer = await runner.run(request);
    const probing = request.argv.at(-1)?.endsWith('/probe');

    return probing
      ? { ...answer, exitCode: 126, stderr: 'exec: probe: Permission denied\n' }
      : answer;
  },
};

cleanTest('a temporary folder that cannot run programs is a clear refusal', async () => {
  const { project, state } = await deployProject('deploy-temp-noexec');

  const refused = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner: noexecRunner }),
  );

  assertEquals(refused.code, 3);
  assertStringIncludes(refused.stdout, 'deploy_temp_not_executable');
  assertStringIncludes(refused.stdout, 'TMPDIR');
  assertStringIncludes(refused.stdout, 'sh exited with code 126');
  assertStringIncludes(refused.stdout, 'exec: probe: Permission denied');
  assertEquals(await deployTags(state), []);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);

  // A command that starts from PATH needs no executable folder.
  const done = await withState(state, () =>
    ace({ args: ['deploy', 'plain', 'main'], cwd: project, runner: noexecRunner }),
  );

  assertEquals(done.code, 0, done.stdout);
});

cleanTest('cleanup removes only the folder this deploy made', async () => {
  const { project, state } = await deployProject('deploy-temp-other');
  const other = join(temporaryFolder(state), 'ace-deploy-other');

  await Deno.mkdir(other);
  await Deno.writeTextFile(join(other, 'kept'), 'x');

  const done = await withState(state, () => deploy(project, 'homelab', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await worktreesLeft(state), ['ace-deploy-other']);
  assertEquals(await Deno.readTextFile(join(other, 'kept')), 'x');
});

cleanTest('a read-only folder the script left next to its worktree is removed too', async () => {
  const { project, state } = await deployProject('deploy-temp-beside');

  await replaceScript(
    project,
    '#!/bin/sh\nmkdir ../beside\ntouch ../beside/f\nchmod a-w ../beside',
  );

  const done = await withState(state, () => deploy(project, 'fails', 'main'));

  assertEquals(done.code, 0, done.stdout);
  assertEquals(await worktreesLeft(state), []);
  assertEquals(await worktreeCount(project), 1);
});

// ── the history ───────────────────────────────────────────────────────────

const deploys = (project: string, ...args: string[]) =>
  ace({ args: ['deploys', ...args], cwd: project, runner });

type Listed = {
  deploys: Record<string, unknown>[];
  skipped: number;
  pending?: Record<string, unknown>[];
  status: { exitCode: number | null; warning?: string } | null;
};

const listing = (stdout: string) => envelope(stdout).result.data as Listed;

async function pushTags(origin: string, ...tags: string[]): Promise<void> {
  const commit = await git(origin, 'rev-parse', 'refs/heads/main');

  for (const tag of tags) {
    await git(origin, 'update-ref', `refs/tags/${tag}`, commit);
  }
}

cleanTest('deploys lists origin newest first, with commit and version', async () => {
  const { project, origin, state } = await deployProject('deploy-history');
  const commit = await git(project, 'rev-parse', 'HEAD');

  await pushTags(
    origin,
    'deploy/homelab/20261031T050817Z-succeeded',
    'deploy/staging/20261101T000000Z-timed_out',
    'deploy/homelab/20261030T000000Z-failed',
  );

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listed.code, 0, listed.stdout);

  assertEquals(listing(listed.stdout), {
    deploys: [
      {
        startedAt: '2026-11-01T00:00:00Z',
        environment: 'staging',
        result: 'timed_out',
        commit,
        version: 'v1.0',
        tag: 'deploy/staging/20261101T000000Z-timed_out',
      },
      {
        startedAt: '2026-10-31T05:08:17Z',
        environment: 'homelab',
        result: 'succeeded',
        commit,
        version: 'v1.0',
        tag: 'deploy/homelab/20261031T050817Z-succeeded',
      },
      {
        startedAt: '2026-10-30T00:00:00Z',
        environment: 'homelab',
        result: 'failed',
        commit,
        version: 'v1.0',
        tag: 'deploy/homelab/20261030T000000Z-failed',
      },
    ],
    skipped: 0,
    pending: [],
    status: null,
  });

  const human = await withState(state, () => deploys(project));

  assertStringIncludes(human.stdout, '2026-10-31 05:08:17Z');
  assertStringIncludes(human.stdout, commit.slice(0, 12));
  assert(human.stdout.indexOf('staging') < human.stdout.indexOf('homelab'));
});

cleanTest('deploys filters by environment and refuses an unknown one', async () => {
  const { project, origin, state } = await deployProject('deploy-history-filter');

  await pushTags(
    origin,
    'deploy/homelab/20261031T050817Z-succeeded',
    'deploy/fails/20261031T050818Z-failed',
  );

  const listed = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertEquals(
    listing(listed.stdout).deploys.map(({ environment }) => environment),
    ['homelab'],
  );

  const refused = await withState(state, () => deploys(project, 'nowhere', '--json'));

  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_environment_unknown' }]);
});

for (const name of ['constructor', 'toString', '__proto__']) {
  cleanTest(`${name} is no environment, whatever object it inherits`, async () => {
    const { project, state } = await deployProject(`deploy-inherited-${name}`);

    const listed = await withState(state, () => deploys(project, name, '--json'));
    const planned = await withState(state, () => plan(project, name, 'main', '--json'));
    const refused = await withState(state, () => deploy(project, name, 'main'));

    assertEquals(listed.code, 2, listed.stdout);
    assertEquals(errorsOf(listed.stdout), [{ id: 'deploy_environment_unknown' }]);
    assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_environment_unknown' }]);
    assertEquals(refused.code, 2, refused.stdout);
    assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_environment_unknown' }]);
  });
}

cleanTest('deploys reads origin only, never local tags', async () => {
  const { base, project, origin, state } = await deployProject('deploy-history-remote');

  await git(project, 'tag', 'deploy/homelab/20200101T000000Z-succeeded');
  await pushTags(origin, 'deploy/homelab/20261031T050817Z-failed');

  const other = join(base, 'second');

  await git(base, 'clone', '-q', '--no-tags', origin, other);

  const here = await withState(state, () => deploys(project, '--json'));
  const there = await withState(state, () => deploys(other, '--json'));

  assertEquals(
    listing(here.stdout).deploys.map(({ tag }) => tag),
    ['deploy/homelab/20261031T050817Z-failed'],
  );

  // Without the local v1.0 the version falls back to the sha; the history itself is the same.
  const withoutVersion = ({ stdout }: { stdout: string }) =>
    listing(stdout).deploys.map(({ tag, commit }) => [tag, commit]);

  assertEquals(withoutVersion(there), withoutVersion(here));
});

cleanTest('a commit that is not local has no version, and the entry still shows', async () => {
  const { base, project, origin, state } = await deployProject('deploy-history-absent');
  const other = join(base, 'other');

  await git(base, 'clone', '-q', origin, other);
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'only there');
  await git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/elsewhere');

  const commit = await git(other, 'rev-parse', 'HEAD');

  await git(origin, 'update-ref', 'refs/tags/deploy/homelab/20261031T050817Z-succeeded', commit);

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listing(listed.stdout).deploys[0].commit, commit);
  assertEquals(listing(listed.stdout).deploys[0].version, null);

  const human = await withState(state, () => deploys(project));

  assertStringIncludes(human.stdout, commit.slice(0, 12));
});

cleanTest('tag names that do not parse are skipped and counted, never fatal', async () => {
  const { project, origin, state } = await deployProject('deploy-history-skipped');

  await pushTags(
    origin,
    'deploy/homelab/20261031T050817Z-succeeded',
    'deploy/homelab/not-a-time',
    'deploy/stray',
    'deploy/homelab/20261399T000000Z-succeeded',
    'deploy/homelab/20260231T000000Z-succeeded',
    'deploy/Bad_Name/20261031T050817Z-succeeded',
    'deploy/homelab/20261031T050817Z-exploded',
    'deploy/homelab/extra/20261031T050817Z-failed',
  );

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(listing(listed.stdout).deploys.length, 1);
  assertEquals(listing(listed.stdout).skipped, 7);

  const human = await withState(state, () => deploys(project));

  assertStringIncludes(human.stdout, 'Skipped 7 tags');
});

cleanTest('deploys with no tags says so and writes nothing', async () => {
  const { project, state } = await deployProject('deploy-history-empty');
  const listed = await withState(state, () => deploys(project));

  assertEquals(listed.code, 0);
  assertEquals(listed.stdout, 'No deploys on origin.\n');
  assertEquals(await Deno.stat(state).catch(() => null), null);
});

cleanTest('a project without deploy environments reaches for no repository', async () => {
  const { project } = await createProject('deploy-history-none');
  const listed = await ace({ args: ['deploys'], cwd: project, runner });

  assertEquals(listed.code, 0, listed.stdout);
});

cleanTest('an origin that cannot be reached has its own identifier and no fallback', async () => {
  const { base, project, state } = await deployProject('deploy-history-unreachable');
  const ran = join(base, 'status-ran');

  await git(project, 'tag', 'deploy/homelab/20200101T000000Z-succeeded');
  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));
  await executable(join(project, 'scripts', 'status.sh'), `#!/bin/sh\necho ran > ${ran}`);

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    (await Deno.readTextFile(join(project, 'ace.yaml'))).replace(
      '    script: scripts/deploy.sh\n',
      '    script: scripts/deploy.sh\n    status: scripts/status.sh\n',
    ),
  );

  for (const args of [['homelab'], []]) {
    const refused = await withState(state, () => deploys(project, ...args, '--json'));

    assertEquals(refused.code, 3);
    assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_history_unreachable' }]);
  }

  const human = await withState(state, () => deploys(project, 'homelab'));

  assertStringIncludes(human.stdout, 'deploy_history_unreachable');
  assertEquals(human.stdout.includes('2020'), false);
  assertEquals(await Deno.stat(ran).catch(() => null), null);
});

cleanTest('a history read at its deadline says origin did not answer', async () => {
  const { project, state } = await deployProject('deploy-history-deadline');
  const runs = { cwd: project, runner: hungOn('ls-remote') };

  const human = await withState(state, () => ace({ args: ['deploys'], ...runs }));

  assertEquals(human.code, 3);
  assertStringIncludes(human.stdout, 'deploy_history_unreachable');
  assertStringIncludes(human.stdout, 'Origin did not answer within the deadline.');
  assertEquals(human.stdout.includes('message is below'), false);

  const parsed = await withState(state, () => ace({ args: ['deploys', '--json'], ...runs }));

  assertEquals(errorsOf(parsed.stdout), [{ id: 'deploy_history_unreachable' }]);
});

for (const command of ['fetch', 'ls-remote']) {
  cleanTest(
    `a deploy whose ${command} reaches its deadline says origin did not answer`,
    async () => {
      const { project, state } = await deployProject(`deploy-origin-deadline-${command}`);

      const human = await withState(state, () =>
        ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner: hungOn(command) }),
      );

      assertEquals(human.code, 3);
      assertStringIncludes(human.stdout, 'deploy_fetch_failed');
      assertStringIncludes(human.stdout, 'Origin did not answer within the deadline.');
      assertEquals(human.stdout.includes('message is below'), false);
    },
  );
}

cleanTest('a refused origin still shows the words of Git', async () => {
  const { base, project, state } = await deployProject('deploy-origin-words');

  await git(project, 'remote', 'set-url', 'origin', join(base, 'gone.git'));

  const listed = await withState(state, () => deploys(project));

  const refused = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main'], cwd: project, runner }),
  );

  assertStringIncludes(listed.stdout, 'does not appear to be a git repository');
  assertStringIncludes(refused.stdout, 'does not appear to be a git repository');
});

// A second environment on a checkout of its own, at services/api, with `url` as its origin.
async function addCheckout(root: string, url: string): Promise<string> {
  const inner = join(root, 'services', 'api');

  await Deno.mkdir(inner, { recursive: true });
  await git(inner, 'init', '-q', '-b', 'main');
  await git(inner, 'remote', 'add', 'origin', url);

  await Deno.writeTextFile(
    join(root, 'ace.yaml'),
    `${await Deno.readTextFile(join(root, 'ace.yaml'))}
repositories: { api: { path: services/api } }
`.replace('  fails: {', '  api: { argv: [pwd], repository: api }\n  fails: {'),
  );

  return inner;
}

cleanTest('two checkouts of one origin list each deploy once', async () => {
  const { project, origin, state } = await deployProject('deploy-history-same-origin');

  await addCheckout(project, origin);
  await pushTags(origin, 'deploy/homelab/20261031T050817Z-failed', 'deploy/not-a-deploy');

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(listing(listed.stdout).deploys.length, 1);
  assertEquals(listing(listed.stdout).skipped, 1);
});

cleanTest('one relative origin in two places is two origins', async () => {
  const { base, project, origin, state } = await deployProject('deploy-history-relative-origin');
  const other = join(project, 'services', 'origin.git');

  await Deno.mkdir(other, { recursive: true });
  await git(base, 'init', '-q', '--bare', '-b', 'main', other);
  await git(project, 'push', '-q', other, 'main');
  await git(project, 'remote', 'set-url', 'origin', '../origin.git');
  await addCheckout(project, '../origin.git');
  await pushTags(origin, 'deploy/homelab/20261031T050817Z-failed');
  await pushTags(other, 'deploy/api/20261031T050819Z-succeeded');

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listed.code, 0, listed.stdout);

  assertEquals(
    listing(listed.stdout).deploys.map(({ environment }) => environment),
    ['api', 'homelab'],
  );
});

cleanTest('plain deploys merges the repositories of the declared environments', async () => {
  const { base, project: root, origin, state } = await deployProject('deploy-history-merged');
  const inner = join(root, 'services', 'api');
  const apiOrigin = join(base, 'api.git');

  await Deno.mkdir(inner, { recursive: true });
  await git(base, 'init', '-q', '--bare', '-b', 'main', apiOrigin);
  await git(inner, 'init', '-q', '-b', 'main');
  await git(inner, 'remote', 'add', 'origin', apiOrigin);
  await git(inner, 'commit', '-q', '--allow-empty', '-m', 'api');
  await git(inner, 'push', '-q', 'origin', 'main');
  await pushTags(apiOrigin, 'deploy/api/20261031T050819Z-succeeded');
  await pushTags(origin, 'deploy/homelab/20261031T050817Z-failed');

  await Deno.writeTextFile(
    join(root, 'ace.yaml'),
    `${await Deno.readTextFile(join(root, 'ace.yaml'))}
repositories: { api: { path: services/api } }
`.replace('  fails: {', '  api: { argv: [pwd], repository: api }\n  fails: {'),
  );

  const listed = await withState(state, () => deploys(root, '--json'));

  assertEquals(listed.code, 0, listed.stdout);

  assertEquals(
    listing(listed.stdout).deploys.map(({ environment }) => environment),
    ['api', 'homelab'],
  );

  const one = await withState(state, () => deploys(root, 'api', '--json'));

  assertEquals(
    listing(one.stdout).deploys.map(({ environment }) => environment),
    ['api'],
  );
});

// ── the status script ─────────────────────────────────────────────────────

const statusScript = [
  '#!/bin/sh',
  'echo "status env=$ACE_DEPLOY_ENV root=$ACE_PROJECT_ROOT cwd=$(pwd) value=$DEPLOY_SECRET"',
  'echo "status to stderr" >&2',
].join('\n');

// A project whose `homelab` environment declares a status script, left in the working tree: it
// runs as the checkout is now, so nothing about it is committed.
async function statusProject(name: string, script: string | null = statusScript) {
  const made = await deployProject(name);
  const { project } = made;

  if (script !== null) {
    await executable(join(project, 'scripts', 'status.sh'), script);
  }

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    (await Deno.readTextFile(join(project, 'ace.yaml'))).replace(
      '    script: scripts/deploy.sh\n',
      '    script: scripts/deploy.sh\n    status: scripts/status.sh\n',
    ),
  );

  return made;
}

cleanTest('deploys <env> prints the history, then runs the status script', async () => {
  const { project, origin, state } = await statusProject('deploy-status');

  await pushTags(origin, 'deploy/homelab/20261031T050817Z-succeeded');

  const child = spawnAce(project, ['deploys', 'homelab'], {
    XDG_STATE_HOME: state,
    TMPDIR: temporaryFolder(state),
  });

  const { code, stdout } = await child.output();
  const printed = new TextDecoder().decode(stdout);

  assertEquals(code, 0, printed);
  assert(printed.indexOf('succeeded') >= 0, printed);
  assert(printed.indexOf('succeeded') < printed.indexOf('status env=homelab'), printed);
  assertStringIncludes(printed, `root=${project} cwd=${project} value=${sentinel}\n`);
});

for (const closed of ['stdout', 'stderr'] as const) {
  cleanTest(`a closed ${closed} leaves the status script to run to its end`, async () => {
    const { base, project, origin, state } = await statusProject(`deploy-status-closed-${closed}`);
    const released = join(base, 'released');
    const finished = join(base, 'finished');

    await pushTags(origin, 'deploy/homelab/20261031T050817Z-succeeded');
    await executable(join(project, 'scripts', 'status.sh'), chattyScript(released, finished, 3));

    const child = spawnAce(project, ['deploys', 'homelab'], {
      XDG_STATE_HOME: state,
      TMPDIR: temporaryFolder(state),
    });

    const other = new Response(await closeOne(child, closed)).text();

    await Deno.writeTextFile(released, 'go');

    const status = await child.status;
    const printed = await other;

    assertEquals(status.code, 0, printed);
    assertEquals(printed.includes('Uncaught'), false, printed);
    assertEquals(await waitForText(finished), 'end');
  });
}

cleanTest('the status script gets the host environment', async () => {
  const { project, state } = await statusProject(
    'deploy-status-host',
    '#!/bin/sh\necho "host=$ACE_TEST_HOST_ONLY"',
  );

  const { runner: capturing, output } = captureRunner();

  Deno.env.set('ACE_TEST_HOST_ONLY', 'from-the-host');

  try {
    const listed = await withState(state, () =>
      ace({ args: ['deploys', 'homelab'], cwd: project, runner: capturing }),
    );

    assertEquals(listed.code, 0, listed.stdout);
  } finally {
    Deno.env.delete('ACE_TEST_HOST_ONLY');
  }

  assertStringIncludes(output.stdout, 'host=from-the-host\n');
});

cleanTest('--json carries the status exit code and the script output goes to stderr', async () => {
  const { project, state } = await statusProject('deploy-status-json');

  const listed = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(listing(listed.stdout).status, { exitCode: 0 });
  assertEquals(listed.stdout.includes(sentinel), false);
  assertEquals(listed.stdout.includes('status env='), false);

  const plain = await withState(state, () => deploys(project, 'fails', '--json'));

  assertEquals(listing(plain.stdout).status, null);
});

cleanTest('the status script runs as the checkout is now, dirty or not', async () => {
  const { project, state } = await statusProject('deploy-status-dirty');
  const { runner: capturing, output } = captureRunner();

  await Deno.writeTextFile(join(project, 'new.txt'), 'x');

  const listed = await withState(state, () =>
    ace({ args: ['deploys', 'homelab'], cwd: project, runner: capturing }),
  );

  assertEquals(listed.code, 0, listed.stdout);
  assertStringIncludes(output.stdout, 'status env=homelab');
  assertEquals(await worktreesLeft(state), []);
});

cleanTest('a status script that fails is a warning, and the command exits 0', async () => {
  const { project, state } = await statusProject(
    'deploy-status-fails',
    '#!/bin/sh\necho down\nexit 4',
  );

  const listed = await withState(state, () => deploys(project, 'homelab'));

  assertEquals(listed.code, 0, listed.stdout);
  assertStringIncludes(listed.stderr, 'exited with code 4');

  const json = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertEquals(json.code, 0);
  assertEquals(listing(json.stdout).status?.exitCode, 4);
  assertStringIncludes(String(listing(json.stdout).status?.warning), 'exited with code 4');
  assertStringIncludes(json.stderr, 'exited with code 4');
});

cleanTest('a missing or non-executable status script is the same warning', async () => {
  const { project, state } = await statusProject('deploy-status-missing', null);
  const missing = await withState(state, () => deploys(project, 'homelab'));

  assertEquals(missing.code, 0, missing.stdout);
  assertStringIncludes(missing.stderr, 'scripts/status.sh does not exist');

  const json = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertEquals(listing(json.stdout).status?.exitCode, null);

  await Deno.writeTextFile(join(project, 'scripts', 'status.sh'), '#!/bin/sh\n');

  const plain = await withState(state, () => deploys(project, 'homelab'));

  assertEquals(plain.code, 0, plain.stdout);
  assertStringIncludes(plain.stderr, 'scripts/status.sh is not executable');
});

cleanTest('plain deploys never runs a status script', async () => {
  const { base, project, state } = await statusProject(
    'deploy-status-plain',
    `#!/bin/sh\necho ran > ${join(testRoot, 'derived-deploy-status-plain', 'ran')}`,
  );

  const listed = await withState(state, () => deploys(project));

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(await Deno.stat(join(base, 'ran')).catch(() => null), null);

  const named = await withState(state, () => deploys(project, 'homelab'));

  assertEquals(named.code, 0, named.stdout);
  assert(await Deno.stat(join(base, 'ran')));
});

cleanTest('a status problem with the environment warns by name and never by value', async () => {
  const { project, state } = await statusProject('deploy-status-env');

  await Deno.writeTextFile(join(project, '.env.deploy'), `LD_PRELOAD=${sentinel}\n`);

  for (const args of [[], ['--json']]) {
    const refused = await withState(state, () => deploys(project, 'homelab', ...args));

    assertEquals(refused.code, 0, refused.stdout);
    assertStringIncludes(refused.stderr, 'LD_PRELOAD');
    assertEquals(refused.stdout.includes(sentinel), false);
    assertEquals(refused.stderr.includes(sentinel), false);
  }

  await Deno.writeTextFile(join(project, '.env.deploy'), `not an assignment ${sentinel}\n`);

  const malformed = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertStringIncludes(malformed.stderr, '.env.deploy');
  assertEquals(malformed.stdout.includes(sentinel), false);
  assertEquals(malformed.stderr.includes(sentinel), false);

  await Deno.remove(join(project, '.env.deploy'));

  const missing = await withState(state, () => deploys(project, 'homelab', '--json'));

  assertEquals(missing.code, 0, missing.stdout);
  assertStringIncludes(String(listing(missing.stdout).status?.warning), '.env.deploy');
  assertEquals(listing(missing.stdout).status?.exitCode, null);
});

cleanTest('the status script has a fixed 60 second deadline, which is a warning', async () => {
  const { project, state } = await statusProject('deploy-status-deadline');
  const requests: ProcessRequest[] = [];

  const timingOut: ProcessRunner = {
    run: async (request) => {
      const answer = await runner.run(request);

      if (request.executable !== '/bin/sh') {
        return answer;
      }

      requests.push(request);

      return { ...answer, exitCode: null, timedOut: true };
    },
  };

  const listed = await withState(state, () =>
    ace({ args: ['deploys', 'homelab'], cwd: project, runner: timingOut }),
  );

  assertEquals(listed.code, 0, listed.stdout);
  assertStringIncludes(listed.stderr, '60 seconds');
  assertEquals(requests[0].timeoutMs, 60000);
  assertEquals(requests[0].group, true);
  assertEquals(requests[0].cwd, project);
  assertEquals(requests[0].argv.slice(0, 3), ['-c', 'exec "$0" "$@"', 'scripts/status.sh']);
});

cleanTest('cancelling the status script exits as a cancel', async () => {
  const { base, project, state } = await statusProject(
    'deploy-status-cancel',
    `#!/bin/sh\necho on > ${join(testRoot, 'derived-deploy-status-cancel', 'running')}\nsleep 30 &\nwait`,
  );

  const controller = new AbortController();

  const waiting = waitForText(join(base, 'running')).then(() => {
    controller.abort();
  });

  const cancelled = await withState(state, () =>
    ace({
      args: ['deploys', 'homelab', '--json'],
      cwd: project,
      runner,
      signal: controller.signal,
    }),
  );

  await waiting;

  assertEquals(cancelled.code, 130);
  assertEquals(errorsOf(cancelled.stdout), [{ id: 'operation_cancelled' }]);
});

cleanTest('a status path follows the rules of a script path', () => {
  assertEquals(referenceErrors({ script: 'a.sh', status: 's.sh' }), []);
  assertEquals(referenceErrors({ script: 'a.sh', status: 'bin/s.sh' }), []);

  for (const status of ['', '/abs/s.sh', 'bin/../s.sh', '../s.sh']) {
    assertEquals(referenceErrors({ script: 'a.sh', status }), ['deploy_status_invalid'], status);
  }
});

cleanTest('a status path need not exist when the manifest is read', async () => {
  const { project, state } = await statusProject('deploy-status-load', null);
  const planned = await withState(state, () => plan(project, 'homelab', 'main', '--json'));

  // The manifest was read: all that stands in the way is its own uncommitted change.
  assertEquals(errorsOf(planned.stdout), [{ id: 'deploy_tree_dirty' }]);
});

// ── a tag that could not be pushed ────────────────────────────────────────

const pendingRefs = async (project: string) =>
  (await git(project, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/ace/pending/'))
    .split('\n')
    .filter(Boolean);

const reportOf = (stdout: string) =>
  (envelope(stdout) as unknown as { report: Record<string, unknown> }).report;

cleanTest('a tag the push missed is kept here and listed until origin has it', async () => {
  const { project, origin, state } = await deployProject('deploy-pending');
  const commit = await git(project, 'rev-parse', 'HEAD');

  const missed = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: hungOn('push') }),
  );

  assertEquals(missed.code, 7, missed.stdout);

  const { tag } = (reportOf(missed.stdout) as { tagPush: { tag: string } }).tagPush;

  assertEquals(await pendingRefs(project), [`refs/ace/pending/${tag} ${commit}`]);
  assertEquals(await deployTags(state), []);

  const pushCommand = `git -C ${project} push origin ${commit}:refs/tags/${tag}`;

  const listed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listed.code, 0, listed.stdout);

  const startedAt = listing(listed.stdout).pending?.[0]?.startedAt;

  assertEquals(listing(listed.stdout), {
    deploys: [],
    skipped: 0,
    pending: [
      {
        startedAt,
        environment: 'homelab',
        result: 'succeeded',
        commit,
        version: 'v1.0',
        tag,
        push: pushCommand,
      },
    ],
    status: null,
  });

  const human = await withState(state, () => deploys(project));

  assertStringIncludes(human.stdout, 'Not on origin yet, recorded here:');
  assertStringIncludes(human.stdout, pushCommand);

  // Once the tag is on origin, the local record has done its job and goes.
  await git(project, 'push', '-q', origin, `${commit}:refs/tags/${tag}`);

  const pushed = await withState(state, () => deploys(project, '--json'));

  assertEquals(listing(pushed.stdout).pending, []);
  assertEquals(
    listing(pushed.stdout).deploys.map((entry) => entry.tag),
    [tag],
  );

  assertEquals(await pendingRefs(project), []);
});

cleanTest('an unreachable origin still shows the deploys recorded here', async () => {
  const { project, state } = await deployProject('deploy-pending-unreachable');
  const commit = await git(project, 'rev-parse', 'HEAD');

  const missed = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: hungOn('push') }),
  );

  const { tag } = (reportOf(missed.stdout) as { tagPush: { tag: string } }).tagPush;
  const runs = { cwd: project, runner: hungOn('ls-remote') };

  const refused = await withState(state, () => ace({ args: ['deploys', '--json'], ...runs }));

  assertEquals(refused.code, 3);
  assertEquals(errorsOf(refused.stdout), [{ id: 'deploy_history_unreachable' }]);

  const { pendingDeploys } = reportOf(refused.stdout) as {
    pendingDeploys: { tag: string; commit: string }[];
  };

  assertEquals(
    pendingDeploys.map((entry) => [entry.tag, entry.commit]),
    [[tag, commit]],
  );

  const human = await withState(state, () => ace({ args: ['deploys'], ...runs }));

  assertStringIncludes(human.stdout, 'deploy_history_unreachable');
  assertStringIncludes(human.stdout, 'Not on origin yet, recorded here:');
  assertStringIncludes(human.stdout, commit.slice(0, 12));
  assertEquals(await pendingRefs(project), [`refs/ace/pending/${tag} ${commit}`]);
});

// ── tags: local and off ───────────────────────────────────────────────────

async function setTags(project: string, mode: string): Promise<void> {
  const path = join(project, 'ace.yaml');

  await Deno.writeTextFile(
    path,
    (await Deno.readTextFile(path)).replace(
      '    script: scripts/deploy.sh\n',
      `    script: scripts/deploy.sh\n    tags: ${mode}\n`,
    ),
  );

  await git(project, 'commit', '-q', '-am', `tags ${mode}`);
  await git(project, 'push', '-q', 'origin', 'main');
}

// Every request, so a test can show origin was never asked.
function recordingRunner(): { runner: ProcessRunner; requests: ProcessRequest[] } {
  const requests: ProcessRequest[] = [];

  return {
    requests,
    runner: {
      run: (request) => {
        requests.push(request);

        return runner.run(request);
      },
    },
  };
}

// The deploy still fetches the ref and reads version tags from origin; only the deploy tag stays off it.
const reachesOrigin = (requests: ProcessRequest[]) =>
  requests.filter(({ argv }) => argv.includes('push') || argv.includes('refs/tags/deploy/*'))
    .length;

cleanTest('tags: local keeps the tag in the checkout and never reaches origin for it', async () => {
  const { project, state } = await deployProject('deploy-tags-local');

  await setTags(project, 'local');

  const commit = await git(project, 'rev-parse', 'HEAD');

  const recorded = recordingRunner();

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: recorded.runner }),
  );

  assertEquals(done.code, 0, done.stdout);

  const { tag } = envelope(done.stdout).result.data as { tag: string };

  assertEquals(await git(project, 'rev-parse', `refs/tags/${tag}`), commit);
  assertEquals(await deployTags(state), []);
  assertEquals(reachesOrigin(recorded.requests), 0);
  assertEquals(done.stderr.includes('Pushing the deploy tag'), false);

  const listed = await withState(state, () =>
    ace({ args: ['deploys', 'homelab', '--json'], cwd: project, runner: recorded.runner }),
  );

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(
    listing(listed.stdout).deploys.map((entry) => [entry.tag, entry.commit]),
    [[tag, commit]],
  );

  assertEquals(reachesOrigin(recorded.requests), 0);

  const planned = await withState(state, () =>
    ace({ args: ['plan', 'deploy', 'homelab', 'main', '--json'], cwd: project, runner }),
  );

  assertEquals((envelope(planned.stdout).result.data as { tags: string }).tags, 'local');
});

cleanTest('tags: off makes no tag and lists no history', async () => {
  const { project, state } = await deployProject('deploy-tags-off');

  await setTags(project, 'off');

  const recorded = recordingRunner();

  const done = await withState(state, () =>
    ace({ args: ['deploy', 'homelab', 'main', '--json'], cwd: project, runner: recorded.runner }),
  );

  assertEquals(done.code, 0, done.stdout);
  assertEquals((envelope(done.stdout).result.data as { tag: string | null }).tag, null);
  assertEquals(await git(project, 'tag', '--list', 'deploy/*'), '');
  assertEquals(reachesOrigin(recorded.requests), 0);

  const listed = await withState(state, () =>
    ace({ args: ['deploys', 'homelab', '--json'], cwd: project, runner: recorded.runner }),
  );

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(listing(listed.stdout).deploys, []);
  assertEquals(reachesOrigin(recorded.requests), 0);
});
