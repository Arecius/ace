import { assert, assertEquals } from '@std/assert';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { createDocker } from '@/docker/docker.ts';
import { createProject, runAce } from './helpers/derivedProject.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';

const WATCH_LABELS = { 'dev.ace.operation': 'run', 'com.docker.compose.project': 'app' };

cleanTest('a natural no-create failure needs no post-exit grace', async () => {
  const { project } = await createProject('app-natural', [
    'tasks: { test: { service: web, argv: [test] } }',
  ]);

  const stack = fakeStack({ runOutcome: { exitCode: 1 }, runLeavesNothing: true });
  const start = Date.now();

  const result = await runAce({
    args: ['run', 'test', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(result.code, 5);
  assertEquals(JSON.parse(result.stdout).report.cleanupComplete, true);
  assert(Date.now() - start < 1000, 'natural exit retained an arbitrary grace');
});

cleanTest('the events subscription confirms readiness without a host clock', async () => {
  const stack = fakeStack();

  const watch = createDocker({
    runner: stack.runner,
    signal: new AbortController().signal,
  }).watchCreates('app-web', WATCH_LABELS, { 'dev.ace.standin': 'true' });

  try {
    assert('ready' in watch, 'no subscription readiness acknowledgement');
    assertEquals(await watch.ready, true);
    const request = stack.requests[0];
    assertEquals(request.argv, ['system', 'dial-stdio']);
    assert(request.stdin instanceof Uint8Array);
    assert(!new TextDecoder().decode(request.stdin).includes('since'));
  } finally {
    await watch.stop();
  }
});

for (const shards of [1, 3]) {
  cleanTest(
    `an Ace kill before create remains incomplete for each of ${shards} shards`,
    async () => {
      const { project } = await createProject(`app-killed-${shards}`, [
        `tasks: { test: { service: web, argv: [test]${shards === 1 ? '' : ', parallel: { shards: 3, cpus: 0.1 }'} } }`,
      ]);

      const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });

      const slots = await Deno.makeTempDir({
        dir: Deno.env.get('ACE_TEST_ROOT')!,
        prefix: 'slots-',
      });

      await Deno.chmod(slots, 0o700);
      const oldSlots = Deno.env.get('ACE_SLOTS_DIR');
      const oldTmp = Deno.env.get('TMPDIR');
      Deno.env.set('TMPDIR', slots);
      Deno.env.set('ACE_SLOTS_DIR', slots);
      const pending: Promise<void>[] = [];
      const names: string[] = [];

      const runner: ProcessRunner = {
        async run(request) {
          if (request.argv[0] === 'info') {
            return outcome({ stdout: '{"cpus":8,"memoryBytes":8589934592}' });
          }

          if (request.argv[0] !== 'compose' || composeTail(request.argv)[0] !== 'run') {
            return stack.runner.run(request);
          }

          const { argv } = request;
          const name = argv[argv.indexOf('--name') + 1];
          names.push(name);
          await request.beforeInterrupt?.(new Promise(() => {}));
          request.onInterrupt?.();
          pending.push(
            new Promise<void>((done) => {
              setTimeout(() => {
                stack.containers.set(name, {
                  name,
                  id: `id-${name}`,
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
              }, 3000);
            }),
          );

          return stack.runner.run(request);
        },
      };

      let result;

      try {
        result = await runAce({
          args: ['run', 'test', '--json'],
          cwd: project,
          runner,
          cleanupTimeoutMs: 4500,
        });
      } finally {
        if (oldTmp === undefined) {
          Deno.env.delete('TMPDIR');
        } else {
          Deno.env.set('TMPDIR', oldTmp);
        }

        if (oldSlots === undefined) {
          Deno.env.delete('ACE_SLOTS_DIR');
        } else {
          Deno.env.set('ACE_SLOTS_DIR', oldSlots);
        }
      }

      await Promise.all(pending);
      const envelope = JSON.parse(result.stdout);
      assertEquals(result.code, 6, result.stdout);
      assertEquals(envelope.report.cleanupComplete, false);
      assertEquals([...envelope.report.cleanupPending].sort(), names.sort());
      assertEquals([...stack.containers.keys()], []);

      for (const name of names) {
        assert(stack.requests.some(({ argv }) => argv[0] === 'rm' && argv.at(-1) === `id-${name}`));
      }

      assert(
        stack.requests
          .filter(({ argv }) => argv[0] === 'compose' && composeTail(argv)[0] === 'run')
          .every((request) => request.group === true),
      );
    },
  );
}

cleanTest(
  'an Ace-ended client with no create stays pending through the cleanup bound',
  async () => {
    const { project } = await createProject('app-no-create', [
      'tasks: { test: { service: web, argv: [test] } }',
    ]);

    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
    let name = '';

    const runner: ProcessRunner = {
      async run(request) {
        if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'run') {
          name = request.argv[request.argv.indexOf('--name') + 1];
          await request.beforeInterrupt?.(new Promise(() => {}));
          request.onInterrupt?.();
        }

        return stack.runner.run(request);
      },
    };

    const started = Date.now();

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner,
      cleanupTimeoutMs: 500,
    });

    const envelope = JSON.parse(result.stdout);
    assertEquals(result.code, 6);
    assertEquals(envelope.report.cleanupComplete, false);
    assertEquals(envelope.report.cleanupPending, [name]);
    assert(Date.now() - started >= 450, 'the observer stopped before the cleanup bound');
    assertEquals(stack.containers.size, 0);
  },
);

// A runner whose `compose run` creates the step's container and removes it at once, as `--rm`
// does, and whose watch gets each destroy event through `onDestroy` (or never, without it).
function witnessedThenGone(
  stack: ReturnType<typeof fakeStack>,
  onDestroy: (deliver: () => void) => void = () => {},
) {
  const seen = { name: '' };

  const runner: ProcessRunner = {
    run(request) {
      if (request.argv[0] === 'system') {
        return stack.runner.run({
          ...request,
          onOutput(bytes, source) {
            if (new TextDecoder().decode(bytes).includes('"destroy"')) {
              onDestroy(() => request.onOutput?.(bytes, source));
            } else {
              request.onOutput?.(bytes, source);
            }
          },
        });
      }

      if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'run') {
        const { argv } = request;
        seen.name = argv[argv.indexOf('--name') + 1];

        stack.containers.set(seen.name, {
          name: seen.name,
          id: 'id-web',
          project: argv[argv.indexOf('--project-name') + 1],
          service: 'web',
          status: 'created',
          hostPorts: {},
          labels: {
            'dev.ace.operation': argv
              .find((value) => value.startsWith('dev.ace.operation='))!
              .split('=')[1],
          },
        });

        stack.containers.delete(seen.name);
      }

      return stack.runner.run(request);
    },
  };

  return { runner, seen };
}

cleanTest('a missing witnessed container without destroy or ID removal is not proof', async () => {
  const { project } = await createProject('app-no-destroy', [
    'tasks: { test: { service: web, argv: [test] } }',
  ]);

  const stack = fakeStack({ runOutcome: { exitCode: 7 }, runLeavesNothing: true });
  const { runner } = witnessedThenGone(stack);

  const result = await runAce({
    args: ['run', 'test', '--json'],
    cwd: project,
    runner,
    cleanupTimeoutMs: 500,
  });

  assertEquals(result.code, 6);
  assertEquals(JSON.parse(result.stdout).report.cleanupComplete, false);
});

// Docker forgets a container before it sends the destroy event: under load an inspection finds it
// gone up to a few hundred milliseconds before the watch hears of it.
cleanTest('a destroy event that arrives after the container is gone still proves it', async () => {
  const { project } = await createProject('app-late-destroy', [
    'tasks: { test: { service: web, argv: [test] } }',
  ]);

  const stack = fakeStack({ runLeavesNothing: true });
  const { runner } = witnessedThenGone(stack, (deliver) => setTimeout(deliver, 150));

  const result = await runAce({ args: ['run', 'test', '--json'], cwd: project, runner });
  const envelope = JSON.parse(result.stdout);

  assertEquals(result.code, 0);
  assertEquals(envelope.result.success, true);
  assertEquals(envelope.report.cleanupComplete, true);
});

cleanTest(
  'a command that ended well with unproven cleanup says so and names its container',
  async () => {
    const { project } = await createProject('app-unproven', [
      'tasks: { test: { service: web, argv: [test] } }',
    ]);

    const stack = fakeStack({ runLeavesNothing: true });
    const { runner, seen } = witnessedThenGone(stack);

    const result = await runAce({
      args: ['run', 'test'],
      cwd: project,
      runner,
      cleanupTimeoutMs: 300,
    });

    assertEquals(result.code, 6);

    assertEquals(result.stdout.trimEnd().split('\n').slice(-4), [
      'cleanup_incomplete: Cleanup did not finish. Inspect the reported resources before retrying.',
      '  The command itself exited with code 0; only its cleanup is unproven.',
      `  Not proven gone: ${seen.name}`,
      '  Look for them with: docker ps -a --filter name=<name>',
    ]);
  },
);
