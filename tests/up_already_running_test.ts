import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { composeTail, fakeStack, outcome } from './helpers/fake-docker.ts';
import { createProject, envelope, git, runAce, withRealGit } from './helpers/derived-project.ts';

type Refusal = {
  success: boolean;
  errors: { id: string; [parameter: string]: unknown }[];
  details?: Record<string, unknown>;
};

const refusal = (stdout: string) => envelope(stdout).result as Refusal;

const conflict =
  'Error response from daemon: Conflict. The container name "/ace-shop-default-3cf3b3af-web-1" is already in use by container "abc".';

const verbs = (stack: ReturnType<typeof fakeStack>, verb: string) =>
  stack.requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === verb);

const lifecycle = (stack: ReturnType<typeof fakeStack>) =>
  stack.requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');

// As `docker compose up` on a running stack: success, and nothing was started.
const already = (workspace: string, services: string[]) => ({
  alreadyRunning: true,
  workspace,
  services,
});

const alreadyRunning = already('default', ['web', 'store']);

// A stack that has been brought up once through the real command.
async function runningStack(name: string, extra: string[] = []) {
  const { base, project } = await createProject(name, extra);
  const stack = fakeStack();

  assertEquals((await runAce({ args: ['up'], cwd: project, runner: stack.runner })).code, 0);
  assertEquals(verbs(stack, 'up').length, 1);

  return { base, project, stack };
}

Deno.test(
  'ace up of a stack that is already running succeeds and Compose is not called',
  async () => {
    const { project, stack } = await runningStack('running');
    const before = stack.requests.length;

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals(envelope(stdout).result.data, alreadyRunning);
    assertEquals(verbs(stack, 'up').length, 1);
    assertEquals(lifecycle(stack).length, 1);

    // Only reads happened after the first command: Compose's model and Docker's own state.
    assertEquals(
      stack.requests
        .slice(before)
        .filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config').length,
      0,
    );
  },
);

Deno.test(
  'already up names the workspace, lists the running services and says what to use',
  async () => {
    const { project, stack } = await runningStack('running');
    const { code, stdout } = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

    assertEquals(code, 0);
    assertEquals(
      stdout,
      'shop · default is already up (services: web, store). Nothing was started and no setup or ' +
        'startup task ran; ace restart restarts it.\n',
    );
  },
);

Deno.test('ace up of a running stack runs neither setup nor startup tasks', async () => {
  const { project } = await createProject('running', [
    'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: .env }] } }',
    'services: { web: { repositories: [app] }, store: {} }',
    'tasks: { seed: { service: web, argv: [seed] } }',
    'startup: { tasks: [seed] }',
  ]);

  await Deno.writeTextFile(join(project, '.env.example'), 'A=1\n');
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  const stack = fakeStack();
  const runner = withRealGit(stack.runner);

  assertEquals((await runAce({ args: ['up'], cwd: project, runner })).code, 0);
  assertEquals(await Deno.readTextFile(join(project, '.env')), 'A=1\n');
  await Deno.remove(join(project, '.env'));

  const runs = () => stack.requests.filter((r) => composeTail(r.argv)[0] === 'run').length;
  const before = runs();

  const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

  assertEquals(code, 0, stdout);
  assertEquals(envelope(stdout).result.data, alreadyRunning);
  assertEquals(runs(), before);
  assertEquals(await Deno.stat(join(project, '.env')).catch(() => null), null);
});

Deno.test('the removed ace stack up is invalid input and starts nothing', async () => {
  const { project, stack } = await runningStack('running');

  const { code, stdout } = await runAce({
    args: ['stack', 'up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(refusal(stdout).errors, [{ id: 'arguments_invalid' }]);
  assertEquals(verbs(stack, 'up').length, 1);
});

Deno.test('ace up -w of a running named workspace names that workspace', async () => {
  const { project } = await createProject('running');
  const stack = fakeStack();
  const runner = withRealGit(stack.runner);

  assertEquals((await runAce({ args: ['up', '-w', 'feature'], cwd: project, runner })).code, 0);

  const { code, stdout } = await runAce({
    args: ['up', '-w', 'feature', '--json'],
    cwd: project,
    runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, already('feature', ['web', 'store']));
  assertEquals(verbs(stack, 'up').length, 1);
});

Deno.test('a stack that is only partly running is started', async () => {
  const { project, stack } = await runningStack('running');
  const store = [...stack.containers.values()].find((c) => c.service === 'store');

  // Stopped, as after an interrupted run.
  (store as NonNullable<typeof store>).status = 'exited';

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(verbs(stack, 'up').length, 2);
  assertEquals(composeTail(verbs(stack, 'up')[1].argv), ['up', '-d', 'web', 'store']);
});

Deno.test('a service that has no container yet is started', async () => {
  const { project, stack } = await runningStack('running');

  for (const [name, container] of stack.containers) {
    if (container.service === 'store') {
      stack.containers.delete(name);
    }
  }

  const { code } = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

  assertEquals(code, 0);
  assertEquals(verbs(stack, 'up').length, 2);
});

Deno.test('only the services the command would start have to be running', async () => {
  const { project, stack } = await runningStack('running');

  for (const [name, container] of stack.containers) {
    if (container.service === 'store') {
      stack.containers.delete(name);
    }
  }

  const { code, stdout } = await runAce({
    args: ['up', 'web', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, already('default', ['web']));
  assertEquals(verbs(stack, 'up').length, 1);
});

Deno.test('a one-shot dependency that finished counts as done', async () => {
  const { project } = await createProject('running');
  const stack = fakeStack({ oneShots: { store: 0 } });

  assertEquals(
    (await runAce({ args: ['up', 'web', 'store'], cwd: project, runner: stack.runner })).code,
    0,
  );

  const { code, stdout } = await runAce({
    args: ['up', 'web', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, already('default', ['store', 'web']));
  assertEquals(verbs(stack, 'up').length, 1);
});

// Another command wins the race: its containers appear while this command's `compose up` fails
// with Docker's name conflict.
function racing(stack: ReturnType<typeof fakeStack>, { winsOnCall }: { winsOnCall: number }) {
  let calls = 0;

  const runner: ProcessRunner = {
    run: (request: ProcessRequest) => {
      if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'up') {
        calls += 1;

        if (calls >= winsOnCall) {
          for (const service of ['web', 'store']) {
            const name = `${request.argv[request.argv.indexOf('--project-name') + 1]}-${service}-1`;

            stack.containers.set(name, {
              name,
              project: request.argv[request.argv.indexOf('--project-name') + 1],
              service,
              status: 'running',
              hostPorts: {},
            });
          }
        }

        return Promise.resolve({
          success: true,
          data: outcome({ exitCode: 1, stderr: conflict }),
          errors: [],
        });
      }

      return stack.runner.run(request);
    },
  };

  return { runner };
}

Deno.test(
  'a name conflict after which the other command is running ends as already up',
  async () => {
    const { project } = await createProject('running');
    const stack = fakeStack();
    const { runner } = racing(stack, { winsOnCall: 1 });

    const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

    assertEquals(code, 0);
    assertEquals(envelope(stdout).result.data, alreadyRunning);
    assertEquals(verbs(stack, 'up').length, 0);
  },
);

Deno.test(
  'the other command that starts during the retry is found after the final failure',
  async () => {
    const { project } = await createProject('running');
    const stack = fakeStack();
    const upCalls: string[] = [];
    const { runner } = racing(stack, { winsOnCall: 2 });

    const counting: ProcessRunner = {
      run: (request) => {
        if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'up') {
          upCalls.push('up');
        }

        return runner.run(request);
      },
    };

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: counting,
    });

    assertEquals(code, 0);
    assertEquals(envelope(stdout).result.data, alreadyRunning);
    assertEquals(upCalls, ['up', 'up']);
  },
);

Deno.test(
  'a name conflict twice with nothing running fails with stack_start_conflict',
  async () => {
    const { project } = await createProject('running');
    const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr: conflict } });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 3);
    assertEquals(refusal(stdout), {
      success: false,
      errors: [{ id: 'stack_start_conflict' }],
      details: { stderr: conflict, exitCode: 1, truncated: false, tool: 'docker compose' },
    });

    assertEquals(verbs(stack, 'up').length, 2);
  },
);

Deno.test(
  'stack_start_conflict says what happened, shows Docker and asks to run it again',
  async () => {
    const { project } = await createProject('running');
    const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr: conflict } });

    const { stdout } = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

    assertEquals(
      stdout,
      `stack_start_conflict: Another command was starting the same stack at the same time and ` +
        `Docker refused a name the other command had just taken. Docker's own message is below. ` +
        `Run the command again.\n` +
        `  docker compose exited with code 1:\n${conflict
          .trimEnd()
          .split('\n')
          .map((line) => `    ${line}\n`)
          .join('')}`,
    );
  },
);
