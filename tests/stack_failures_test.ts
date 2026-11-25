import { assert, assertEquals } from '@std/assert';
import { composeTail, fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, runAce } from './helpers/derived-project.ts';

type Refusal = {
  success: boolean;
  errors: { id: string; [parameter: string]: unknown }[];
  details?: Record<string, unknown>;
};

const refusal = (stdout: string) => envelope(stdout).result as Refusal;

const conflict =
  'Error response from daemon: Conflict. The container name "/ace-shop-default-3cf3b3af-web-1" is already in use by container "abc".';

const upRequests = (stack: ReturnType<typeof fakeStack>) =>
  stack.requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'up');

Deno.test('a compose config failure carries the tool and its own message', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failCompose: { verb: 'config', exitCode: 1, stderr: 'yaml: bad indent' },
  });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(refusal(stdout), {
    success: false,
    errors: [{ id: 'compose_failed' }],
    details: { stderr: 'yaml: bad indent', exitCode: 1, truncated: false, tool: 'docker compose' },
  });
});

Deno.test('a Docker daemon that is not running reaches the user with its message', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failDocker: {
      verb: 'ps',
      exitCode: 1,
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.',
    },
  });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(refusal(stdout), {
    success: false,
    errors: [{ id: 'docker_inspect_failed' }],
    details: {
      stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.',
      exitCode: 1,
      truncated: false,
      tool: 'docker',
    },
  });

  const text = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

  assert(text.stdout.includes('Cannot connect to the Docker daemon'), text.stdout);
  assert(text.stdout.includes('\n  docker exited with code 1:\n    Cannot'), text.stdout);
});

Deno.test('a failed docker inspect of one object carries the tool and its message', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failDocker: { verb: 'volume', exitCode: 1, stderr: 'permission denied while reading volumes' },
  });

  const { stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  assertEquals(refusal(stdout).errors, [{ id: 'permission_denied' }]);
  assertEquals(refusal(stdout).details?.tool, 'docker');
});

Deno.test('a task prerequisite that Compose refuses carries the tool and its message', async () => {
  const { project } = await createProject('failures', [
    'tasks: { migrate: { service: web, requires: [store], argv: [migrate] } }',
  ]);

  const stack = fakeStack({
    failCompose: { verb: 'up', exitCode: 1, stderr: 'no such image: store' },
  });

  const { code, stdout } = await runAce({
    args: ['run', 'migrate', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(refusal(stdout), {
    success: false,
    errors: [{ id: 'compose_failed' }],
    details: {
      stderr: 'no such image: store',
      exitCode: 1,
      truncated: false,
      tool: 'docker compose',
    },
  });
});

Deno.test('a failed task shows the exit code of its child in plain output', async () => {
  const { project } = await createProject('failures', [
    'tasks: { fails: { service: web, argv: [fail] } }',
  ]);

  const stack = fakeStack({ runOutcome: { exitCode: 7 } });

  const { code, stdout } = await runAce({
    args: ['run', 'fails'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 5);
  assert(stdout.includes('task_failed'), stdout);
  assert(stdout.includes('\n  Exited with code 7.'), stdout);
});

Deno.test('restart fails with the tool and its message when Compose fails', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failCompose: { verb: 'restart', exitCode: 1, stderr: 'restart failed' },
  });

  const { code, stdout } = await runAce({
    args: ['restart', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(refusal(stdout), {
    success: false,
    errors: [{ id: 'compose_failed' }],
    details: { stderr: 'restart failed', exitCode: 1, truncated: false, tool: 'docker compose' },
  });
});

Deno.test('a Compose name conflict on up is retried once and then succeeds', async () => {
  const { project } = await createProject('failures');
  const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr: conflict, times: 1 } });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(upRequests(stack).length, 2);
});

Deno.test('when the retry also fails, the original refusal is reported', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failCompose: { verb: 'up', exitCode: 1, stderr: [conflict, 'second refusal'] },
  });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(refusal(stdout).errors, [{ id: 'compose_failed' }]);
  assertEquals(refusal(stdout).details?.stderr, conflict);
  assertEquals(upRequests(stack).length, 2);
});

Deno.test('a Compose failure that is not a name conflict is not retried', async () => {
  const { project } = await createProject('failures');

  const stack = fakeStack({
    failCompose: { verb: 'up', exitCode: 1, stderr: 'pull access denied' },
  });

  const { code } = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  assertEquals(code, 4);
  assertEquals(upRequests(stack).length, 1);
});

Deno.test('a failed startup task keeps the report of the stack and names the task', async () => {
  const { project } = await createProject('failures', [
    'tasks: { ok: { service: web, argv: [ok] }, bad: { service: web, argv: [bad] } }',
    'startup: { tasks: [ok, bad] }',
  ]);

  const stack = fakeStack({ runOutcome: { exitCode: 3 } });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const { report } = envelope(stdout) as unknown as { report: Record<string, unknown> };

  assertEquals(code, 5);
  assertEquals(report.startupTasks, []);
  assertEquals(report.startupFailed, 'ok');
  assertEquals('completed' in report, false);
  assertEquals('halted' in report, false);
});
