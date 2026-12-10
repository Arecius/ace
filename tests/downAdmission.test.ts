import { assertEquals } from '@std/assert';
import { Cancel } from '@/runs/operations/cancel.ts';
import { Open } from '@/runs/operations/open.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProject, runAce, testRoot } from './helpers/derivedProject.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { within } from './helpers/deadline.ts';

const pause = (ms: number) =>
  new Promise<void>((done) => {
    setTimeout(done, ms);
  });

for (const force of [false, true]) {
  cleanTest(`down ${force ? 'cancels' : 'refuses'} a container-less live run`, async () => {
    const { project } = await createProject(`down-admission-${force}`, [
      'tasks: { test: { service: web, argv: ["true"] } }',
    ]);

    const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
    const previous = Deno.env.get('ACE_SLOTS_DIR');
    Deno.env.set('ACE_SLOTS_DIR', folder);
    const stack = fakeStack();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    let entered!: () => void;

    const ready = new Promise<void>((done) => {
      entered = done;
    });

    let cancelled = false;

    const runner: ProcessRunner = {
      async run(request) {
        if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'run') {
          entered();

          if (!request.signal.aborted) {
            await new Promise<void>((done) => {
              request.signal.addEventListener('abort', () => done(), { once: true });
            });
          }

          cancelled = true;

          return outcome({ cancelled: true, exitCode: null });
        }

        return stack.runner.run(request);
      },
    };

    const running = runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner,
      signal: controller.signal,
      cleanupTimeoutMs: 100,
    });

    try {
      await within('the task to reach compose run', ready);
      assertEquals(stack.containers.size, 0);

      const down = await runAce({
        args: ['down', ...(force ? ['--force'] : []), '--json'],
        cwd: project,
        runner,
      });

      assertEquals(down.code === 0, force, down.stdout);
      assertEquals(cancelled, force, down.stdout);
      assertEquals(
        stack.requests.some(({ argv }) => composeTail(argv)[0] === 'down'),
        force,
      );
    } finally {
      controller.abort();
      await within('the cancelled task to end', running);
      clearTimeout(timer);

      if (previous === undefined) {
        Deno.env.delete('ACE_SLOTS_DIR');
      } else {
        Deno.env.set('ACE_SLOTS_DIR', previous);
      }

      await Deno.remove(folder, { recursive: true });
    }
  });
}

cleanTest('down excludes run admission until teardown ends', async () => {
  const { project } = await createProject('down-admission-race', [
    'tasks: { test: { service: web, argv: ["true"] } }',
  ]);

  const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', folder);
  const stack = fakeStack();
  let running: ReturnType<typeof runAce> | undefined;
  let admitted = false;
  let admittedDuringTeardown = false;

  const runner: ProcessRunner = {
    async run(request) {
      const verb = request.argv[0] === 'compose' ? composeTail(request.argv)[0] : '';

      if (verb === 'run') {
        admitted = true;
      }

      const result = await stack.runner.run(request);

      if (
        !running &&
        request.argv[0] === 'ps' &&
        request.argv.includes('label=dev.ace.operation')
      ) {
        running = runAce({ args: ['run', 'test', '--json'], cwd: project, runner });
      }

      if (verb === 'down') {
        await pause(100);
        admittedDuringTeardown = admitted;
      }

      return result;
    },
  };

  try {
    const down = await runAce({ args: ['down', '--json'], cwd: project, runner });
    assertEquals(down.code, 0, down.stdout);
    assertEquals(admittedDuringTeardown, false);
    assertEquals((await within('the task to end', Promise.resolve(running)))?.code, 0);
    assertEquals(admitted, true);
  } finally {
    await within('the task to end', Promise.resolve(running));

    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }

    await Deno.remove(folder, { recursive: true });
  }
});

cleanTest('owner cancellation reports a live owner that exceeds its deadline', async () => {
  const owner = await Open.execute({});

  try {
    const result = await resultOf(() =>
      Cancel.execute({ runs: [{ path: owner.path, task: 'test' }], timeoutMs: 10 }),
    );

    assertEquals(result, {
      success: false,
      errors: [{ id: 'cleanup_incomplete' }, { id: 'stack_task_cancel_timeout', task: 'test' }],
    });
  } finally {
    await owner.close(false);
  }
});

for (const force of [true]) {
  cleanTest(
    `startup force cancellation ${force ? 'cancels' : 'refuses'} a container-less live run`,
    async () => {
      const { project } = await createProject(`startup-admission-${force}`, [
        'tasks: { test: { service: web, argv: ["true"] } }',
        'startup: { tasks: [test] }',
      ]);

      const folder = await Deno.makeTempDir({ dir: testRoot, prefix: 'owners-' });
      const previous = Deno.env.get('ACE_SLOTS_DIR');
      Deno.env.set('ACE_SLOTS_DIR', folder);
      const stack = fakeStack();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      let entered!: () => void;

      const ready = new Promise<void>((done) => {
        entered = done;
      });

      let cancelled = false;

      const runner: ProcessRunner = {
        async run(request) {
          if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === 'run') {
            entered();

            if (!request.signal.aborted) {
              await new Promise<void>((done) => {
                request.signal.addEventListener('abort', () => done(), { once: true });
              });
            }

            cancelled = true;

            return outcome({ cancelled: true, exitCode: null });
          }

          return stack.runner.run(request);
        },
      };

      const running = runAce({
        args: ['up', '--json'],
        cwd: project,
        runner,
        signal: controller.signal,
        cleanupTimeoutMs: 100,
      });

      try {
        await within('the task to reach compose run', ready);

        const down = await runAce({
          args: ['down', ...(force ? ['--force'] : []), '--json'],
          cwd: project,
          runner,
        });

        assertEquals(down.code === 0, force, down.stdout);
        assertEquals(cancelled, force, down.stdout);
        assertEquals(controller.signal.aborted, false, 'owner must cancel before fixture deadline');
        assertEquals(
          stack.requests.some(({ argv }) => composeTail(argv)[0] === 'down'),
          force,
        );
      } finally {
        controller.abort();
        await within('the task to end', Promise.resolve(running));
        clearTimeout(timer);

        if (previous === undefined) {
          Deno.env.delete('ACE_SLOTS_DIR');
        } else {
          Deno.env.set('ACE_SLOTS_DIR', previous);
        }

        await Deno.remove(folder, { recursive: true });
      }
    },
  );
}
