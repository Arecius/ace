import { assert, assertEquals } from '@std/assert';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { createProject, runAce } from './helpers/derived-project.ts';
import { cleanTest } from './helpers/fixture-processes.ts';
import { composeTail, fakeStack, outcome } from './helpers/fake-docker.ts';

async function project(name: string) {
  return (await createProject(`proof-${name}`, ['tasks: { test: { service: web, argv: [test] } }']))
    .project;
}

cleanTest('cleanup proof never removes a replacement by its reusable name', async () => {
  const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
  let replacement = '';

  const runner: ProcessRunner = {
    async run(request) {
      const result = await stack.runner.run(request);

      if (request.argv[0] === 'create' && result.success && result.data.exitCode === 0) {
        replacement = request.argv[request.argv.indexOf('--name') + 1];
        stack.containers.set(replacement, {
          name: replacement,
          project: 'app',
          service: 'web',
          status: 'running',
          hostPorts: {},
        });
      }

      return result;
    },
  };

  await runAce({ args: ['run', 'test', '--json'], cwd: await project('replacement'), runner });
  assertEquals(stack.containers.get(replacement)?.project, 'app');
  assert(!stack.requests.some(({ argv }) => argv[0] === 'rm' && argv.at(-1) === replacement));
});

cleanTest('cleanup proof holds the name after an ordinary failure with late creation', async () => {
  const stack = fakeStack({ runOutcome: { exitCode: 7 }, runLeavesNothing: true });
  let pending: Promise<void> | undefined;

  const runner: ProcessRunner = {
    async run(request) {
      const result = await stack.runner.run(request);

      if (composeTail(request.argv)[0] === 'run') {
        const { argv } = request;
        pending = new Promise<void>((done) => {
          setTimeout(() => {
            const name = argv[argv.indexOf('--name') + 1];
            stack.containers.set(name, {
              name,
              project: argv[argv.indexOf('--project-name') + 1],
              service: 'web',
              status: 'created',
              hostPorts: {},
              labels: {
                'dev.ace.operation': argv
                  .find((v) => v.startsWith('dev.ace.operation='))!
                  .split('=')[1],
              },
            });

            done();
          }, 200);
        });
      }

      return result;
    },
  };

  const result = await runAce({
    args: ['run', 'test', '--json'],
    cwd: await project('failure'),
    runner,
  });

  await pending;
  assertEquals(result.code, 5, result.stdout);
  assertEquals([...stack.containers.keys()], []);
  assert(stack.requests.some(({ argv }) => argv[0] === 'create'));
});

cleanTest(
  'cleanup proof removes a labelled stand-in even when create throws after creation',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);

        if (request.argv[0] === 'create' && result.success && result.data.exitCode === 0) {
          throw new Error('create response lost');
        }

        return result;
      },
    };

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('exception'),
      runner,
    });

    assertEquals([...stack.containers.keys()], []);
    assert(stack.requests.some(({ argv }) => argv.includes('dev.ace.standin=true')));
    assertEquals(JSON.parse(result.stdout).report.cleanupComplete, false);
    assertEquals(result.code, 6);
  },
);

cleanTest(
  'cleanup proof bounds a single Docker call by the remaining 20 second deadline',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
    let requestSeen: ProcessRequest | undefined;

    const runner: ProcessRunner = {
      async run(request) {
        if (request.argv[0] === 'create') {
          requestSeen = request;
          // An unresponsive adapter still has a finite fixture deadline.
          await new Promise((resolve) => {
            setTimeout(resolve, 21000);
          });

          return { success: true, data: outcome({ exitCode: 1 }), errors: [] };
        }

        return stack.runner.run(request);
      },
    };

    const start = Date.now();

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('deadline'),
      runner,
    });

    const elapsed = Date.now() - start;
    // Join the fixture before ending the test, including on a failed assertion.
    await new Promise((resolve) => {
      setTimeout(resolve, Math.max(0, 21200 - (Date.now() - start)));
    });

    assert(elapsed < 20750, `cleanup took ${elapsed}ms`);
    assert(requestSeen && requestSeen.timeoutMs !== null && requestSeen.timeoutMs <= 20000);
    assert(requestSeen.signal.aborted);
    assertEquals(result.code, 6, result.stdout);
    assertEquals(JSON.parse(result.stdout).report.cleanupComplete, false);
  },
);

for (const command of ['run', 'down']) {
  cleanTest(
    `cleanup proof ${command} recovers only its project's labelled stand-ins by ID`,
    async () => {
      const cwd = await project(`recover-${command}`);
      const stack = fakeStack();

      const runner: ProcessRunner = {
        async run(request) {
          const result = await stack.runner.run(request);

          if (composeTail(request.argv)[0] === 'config') {
            const own = request.argv[request.argv.indexOf('--project-name') + 1];

            for (const [name, projectName, labels] of [
              ['app-held', own, { 'dev.ace.standin': 'true', 'dev.ace.operation': 'old' }],
              ['app-foreign', 'app', { 'dev.ace.standin': 'true', 'dev.ace.operation': 'old' }],
              ['app-unlabelled', own, {}],
            ] as const) {
              stack.containers.set(name, {
                name,
                project: projectName,
                labels,
                service: '',
                status: 'created',
                hostPorts: {},
              });
            }
          }

          return result;
        },
      };

      const result = await runAce({
        args: command === 'run' ? ['run', 'test', '--json'] : ['down', '--json'],
        cwd,
        runner,
      });

      assertEquals(result.code, 0, result.stdout);
      assert(stack.requests.some(({ argv }) => argv[0] === 'rm' && argv.at(-1) === 'cid-app-held'));
      assert(
        !stack.requests.some(
          ({ argv }) =>
            argv[0] === 'rm' && ['cid-app-foreign', 'cid-app-unlabelled'].includes(argv.at(-1)!),
        ),
      );

      assert(stack.containers.has('app-foreign'));
    },
  );
}
