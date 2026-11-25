import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import type { ProcessRequest } from '@/infrastructure/process.ts';
import { fakeStack, outcome } from './helpers/fake-docker.ts';
import {
  createProject,
  createRepositoryProject,
  runAce,
  withRealGit,
} from './helpers/derived-project.ts';

type Refusal = {
  result: {
    success: boolean;
    errors: { id: string; [parameter: string]: unknown }[];
    details?: { stderr: string; tool?: string };
  };
};

const parse = (stdout: string): Refusal => JSON.parse(stdout);

Deno.test(
  "a branch already checked out elsewhere is branch_in_use with git's own message",
  async () => {
    const { project } = await createRepositoryProject('refusal');
    const runner = withRealGit(fakeStack().runner);

    assertEquals(
      (await runAce({ args: ['workspace', 'create', 'a'], cwd: project, runner })).code,
      0,
    );

    const { code, stdout } = await runAce({
      args: ['workspace', 'create', 'b', '--branch', 'app:ace/a', '--json'],
      cwd: project,
      runner,
    });

    const { result } = parse(stdout);

    assertEquals(code, 3);
    assertEquals(result.errors, [{ id: 'branch_in_use' }]);
    assertEquals(result.details?.tool, 'git');
    assert(
      /already (used by worktree|checked out)/.test(result.details?.stderr ?? ''),
      result.details?.stderr,
    );
  },
);

Deno.test(
  'a workspace folder holding other files is workspace_path_exists and lists them',
  async () => {
    const { base, project } = await createRepositoryProject('refusal');
    const folder = join(base, 'shop-workspaces', 'feature');

    await Deno.mkdir(folder, { recursive: true });
    await Deno.writeTextFile(join(folder, 'in-the-way.txt'), 'x');

    const { code, stdout } = await runAce({
      args: ['workspace', 'create', 'feature', '--json'],
      cwd: project,
      runner: withRealGit(fakeStack().runner),
    });

    const { result } = parse(stdout);

    assertEquals(code, 3);
    assertEquals(result.errors, [{ id: 'workspace_path_exists' }]);
    assertEquals(result.details?.stderr, 'in-the-way.txt');
  },
);

Deno.test('a permission error from git is permission_denied, never git_failed', async () => {
  const { project } = await createRepositoryProject('refusal');
  const stack = fakeStack();
  const real = withRealGit(stack.runner);

  const runner = {
    run: (request: ProcessRequest) =>
      request.executable === 'git' && request.argv.includes('worktree')
        ? Promise.resolve(
            succeed(
              outcome({
                exitCode: 128,
                stderr: "fatal: could not create leading directories of '/x/y': Permission denied",
              }),
            ),
          )
        : real.run(request),
  };

  const json = await runAce({
    args: ['workspace', 'create', 'feature', '--json'],
    cwd: project,
    runner,
  });

  const { result } = parse(json.stdout);

  assertEquals(result.errors, [{ id: 'permission_denied' }]);
  assertEquals(result.details?.tool, 'git');

  // The plain output names the identifier, the tool and the tool's own message.
  await Deno.remove(join(project, '..', 'shop-workspaces'), { recursive: true });

  const plain = await runAce({ args: ['workspace', 'create', 'feature'], cwd: project, runner });

  assertEquals(plain.stdout.includes('permission_denied:'), true);
  assertEquals(plain.stdout.includes('\n  git exited with code'), true);
  assertEquals(plain.stdout.includes('Permission denied'), true);
  assertEquals(plain.stdout.includes('git_failed'), false);
});

Deno.test('a taken port on compose up names the tool and keeps its message', async () => {
  const { project } = await createProject('refusal');
  const stderr = 'Bind for 127.0.0.1:38080 failed: port is already allocated';
  const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr } });
  const json = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  assertEquals(json.code, 4);
  assertEquals(parse(json.stdout).result.errors, [{ id: 'compose_failed' }]);
  assertEquals(parse(json.stdout).result.details?.tool, 'docker compose');
  assertEquals(parse(json.stdout).result.details?.stderr, stderr);

  const plain = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

  assertEquals(plain.stdout.includes(`compose_failed:`), true);
  assertEquals(plain.stdout.includes('\n  docker compose exited with code'), true);
  assertEquals(plain.stdout.includes(`\n    ${stderr}`), true);
});

Deno.test('a permission error from Docker is permission_denied with its message', async () => {
  const { project } = await createProject('refusal');
  const stderr = 'permission denied while trying to connect to the Docker daemon socket';
  const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr } });
  const { stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  assertEquals(parse(stdout).result.errors, [{ id: 'permission_denied' }]);
  assertEquals(parse(stdout).result.details?.stderr, stderr);
});

Deno.test('an unknown plan target is an invalid command, not an unimplemented one', async () => {
  const { project } = await createProject('refusal');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['plan', 'bogus', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(parse(stdout).result.errors, [{ id: 'arguments_invalid' }]);
});
