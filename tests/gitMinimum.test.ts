import { assertEquals, assertStringIncludes } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import { testRoot } from './helpers/testRoot.ts';
import {
  createProject,
  createRepositoryProject,
  envelope,
  git,
  listTree,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

// Real Git for everything but its version, which is the one given.
function gitPrinting(version: string, fake: ProcessRunner): ProcessRunner {
  const real = withRealGit(fake);

  return {
    async run(request) {
      const outcome = await real.run(request);

      return request.executable === 'git' && request.argv[0] === '--version'
        ? { ...outcome, stdout: `${version}\n` }
        : outcome;
    },
  };
}

const tooOld = { id: 'git_too_old', installed: '2.34.1', minimum: '2.36' };

Deno.test('an old Git refuses a workspace of a repository before anything is made', async () => {
  const { base, project } = await createRepositoryProject('gitmin');
  const before = await listTree(base);
  const stack = fakeStack();
  const runner = gitPrinting('git version 2.34.1', stack.runner);

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner,
  });

  assertEquals(code, 4, stdout);
  assertEquals(envelope(stdout).result, { success: false, errors: [tooOld] });
  assertEquals(await listTree(base), before);

  const human = await runAce({ args: ['workspace', 'create', 'feature'], cwd: project, runner });

  assertStringIncludes(
    human.stdout,
    'git_too_old: Git 2.34.1 is older than 2.36, the oldest Ace works with. Update Git: until then workspaces, ace init in a repository and deploys are refused.',
  );
});

Deno.test('an old Git refuses a deploy, its plan and its history', async () => {
  const { project } = await createProject('gitmin-deploy', [
    'workspaces: { mode: worktree }',
    'deploy: { homelab: { argv: [sh, -c, "true"] } }',
  ]);

  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'one');

  for (const args of [
    ['deploy', 'homelab', 'main'],
    ['plan', 'deploy', 'homelab', 'main'],
    ['deploys'],
  ]) {
    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: project,
      runner: gitPrinting('git version 2.34.1', fakeStack().runner),
    });

    assertEquals(code, 4, stdout);
    assertEquals(envelope(stdout).result.errors, [tooOld], args.join(' '));
  }
});

Deno.test('an old Git refuses init in a repository and not in a plain folder', async () => {
  const { project } = await createProject('gitmin-init');
  await Deno.remove(join(project, 'ace.yaml'));

  const init = () =>
    runAce({
      args: ['init', '--json'],
      cwd: project,
      runner: gitPrinting('git version 2.34.1', fakeStack().runner),
    });

  await git(project, 'init', '-q', '-b', 'main');

  const refused = await init();

  assertEquals(refused.code, 4, refused.stdout);
  assertEquals(envelope(refused.stdout).result, { success: false, errors: [tooOld] });
  assertEquals(await Deno.stat(join(project, 'ace.yaml')).catch(() => null), null);

  await Deno.remove(join(project, '.git'), { recursive: true });

  const made = await init();

  assertEquals(made.code, 0, made.stdout);
});

Deno.test('an old Git stops nothing that has no repository to work on', async () => {
  const { project } = await createProject('gitmin-plain');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: gitPrinting('git version 2.34.1', stack.runner),
  });

  assertEquals(code, 0, stdout);
});

Deno.test('a Git whose version cannot be read is not refused', async () => {
  const { project } = await createRepositoryProject('gitmin-unread');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner: gitPrinting('git version unknown', stack.runner),
  });

  assertEquals(code, 0, stdout);
});

Deno.test('the test script stops on an older Git with one line', async () => {
  const base = await Deno.makeTempDir({ dir: testRoot });
  const script = join(dirname(fromFileUrl(import.meta.url)), '..', 'scripts', 'test.sh');

  await Deno.writeTextFile(join(base, 'git'), '#!/bin/sh\necho "git version 2.34.1"\n', {
    mode: 0o755,
  });

  const { code, stdout, stderr } = await new Deno.Command('/bin/sh', {
    args: [script, 'tests/no-such-file.test.ts'],
    // A folder of its own for the script's link to Deno, which the running suite uses its own of.
    env: {
      PATH: `${base}:${dirname(Deno.execPath())}:/bin:/usr/bin`,
      DENO_TEST_BIN_DIR: join(base, 'deno-bin'),
    },
    stdout: 'piped',
    stderr: 'piped',
  }).output();

  const decoder = new TextDecoder();

  assertEquals(code, 1, decoder.decode(stderr));
  assertEquals(decoder.decode(stdout), '');
  assertEquals(
    decoder.decode(stderr),
    'test: Git 2.34.1 is older than 2.36, which Ace and this suite need.\n',
  );
});

Deno.test('doctor says in words what an old or unreadable Git means', async () => {
  const { project } = await createRepositoryProject('gitmin-doctor');
  const stack = fakeStack();

  const doctor = (version: string) =>
    runAce({ args: ['doctor'], cwd: project, runner: gitPrinting(version, stack.runner) });

  assertStringIncludes(
    (await doctor('git version 2.34.1')).stdout,
    'Git 2.34.1 is older than 2.36, the oldest Ace works with. Update Git: until then workspaces, ace init in a repository and deploys are refused.',
  );

  assertStringIncludes(
    (await doctor('git version unknown')).stdout,
    'Ace could not read the version of Git. It needs 2.36 or later.',
  );
});
