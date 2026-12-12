import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { createDocker } from '@/docker/docker.ts';
import { Open } from '@/runs/operations/open.ts';
import {
  type ProcessRequest,
  type ProcessRunner,
  shellQuote,
} from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { createProject, runAce } from './helpers/derivedProject.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';
import { testRoot } from './helpers/testRoot.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import { within } from './helpers/deadline.ts';

const WATCH_LABELS = { 'dev.ace.operation': 'run', 'com.docker.compose.project': 'app' };

async function project(name: string) {
  return (await createProject(`proof-${name}`, ['tasks: { test: { service: web, argv: [test] } }']))
    .project;
}

cleanTest('a silent events client exits when its owner is SIGKILLed', async () => {
  if (Deno.build.os !== 'linux') {
    return;
  }

  const root = await Deno.makeTempDir({ dir: testRoot });
  const bin = join(root, 'bin');
  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(bin, 'docker'),
    `#!/bin/sh\nprintf '%s' "$$" > ${shellQuote(join(root, 'events.pid'))}\nexec sleep 3\n`,
    { mode: 0o755 },
  );

  const dockerModule = new URL('../src/docker/lib/client.ts', import.meta.url).href;
  const processModule = new URL('../src/infrastructure/process/runner.ts', import.meta.url).href;
  await Deno.writeTextFile(
    join(root, 'owner.ts'),
    `
    import { createDocker } from ${JSON.stringify(dockerModule)};
    import { createProcessRunner } from ${JSON.stringify(processModule)};
    setTimeout(() => Deno.exit(0), 6000);
    createDocker({ runner: createProcessRunner(), signal: new AbortController().signal }).watchCreates('app-web', ${JSON.stringify(WATCH_LABELS)}, { 'dev.ace.standin': 'true' });
  `,
  );

  const owner = new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--no-check',
      '-A',
      '--config',
      new URL('../deno.json', import.meta.url).pathname,
      join(root, 'owner.ts'),
    ],
    cwd: root,
    env: {
      ...Deno.env.toObject(),
      PATH: `${bin}:/usr/bin:/bin`,
    },
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).spawn();

  const pause = (ms: number) =>
    new Promise((done) => {
      setTimeout(done, ms);
    });

  const stat = async (pid: number) => {
    const result = await new Deno.Command('/bin/sh', {
      args: ['-c', 'cat "/proc/$1/stat" 2>/dev/null', 'app', String(pid)],
      stdout: 'piped',
      stderr: 'null',
    }).output();

    return result.success ? new TextDecoder().decode(result.stdout) : '';
  };

  const exists = async (pid: number) => Boolean(await stat(pid));
  let eventsPid = 0;
  let killed = false;
  let owned = false;

  try {
    const parent = Number((await stat(owner.pid)).split(') ')[1].split(' ')[1]);
    assertEquals(parent, Deno.pid);
    owned = true;
    const readyUntil = Date.now() + 3000;

    while (!eventsPid && Date.now() < readyUntil) {
      eventsPid = Number(await Deno.readTextFile(join(root, 'events.pid')).catch(() => ''));

      if (!eventsPid) {
        await pause(20);
      }
    }

    assert(eventsPid > 0, 'events fixture did not start');
    let ancestor = eventsPid;

    while (ancestor !== owner.pid && ancestor > 1) {
      ancestor = Number((await stat(ancestor)).split(') ')[1].split(' ')[1]);
    }

    assertEquals(ancestor, owner.pid);
    owner.kill('SIGKILL');
    killed = true;
    await owner.status;
    const until = Date.now() + 1000;

    while ((await exists(eventsPid)) && Date.now() < until) {
      await pause(20);
    }

    assertEquals(await exists(eventsPid), false, 'silent events client survived the killed owner');
  } finally {
    if (!killed && owned) {
      try {
        owner.kill('SIGKILL');
      } catch {
        /* Already exited. */
      }
    }

    await owner.status;
    // Join the finite fixture even when the red assertion finds the orphan. Never signal it
    // after it has ceased to be our descendant.
    const until = Date.now() + 4000;

    while (eventsPid && (await exists(eventsPid)) && Date.now() < until) {
      await pause(20);
    }

    assert(!eventsPid || !(await exists(eventsPid)), 'events fixture exceeded its own deadline');
    await Deno.remove(root, { recursive: true });
  }
});

for (const phase of ['active', 'pre-create', 'cleanup', 'direct', 'inherited']) {
  cleanTest(`a ${phase} compose client exits when its owner is SIGKILLed`, async () => {
    if (Deno.build.os !== 'linux') {
      return;
    }

    const root = await Deno.makeTempDir({ dir: testRoot });
    const bin = join(root, 'bin');
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, 'docker'),
      `#!/bin/sh\nprintf '%s' "$$" > ${shellQuote(
        join(root, 'compose.pid'),
      )}\ntrap 'wait; exit 143' TERM\nsleep 3 &\nprintf '%s' "$!" > ${shellQuote(
        join(root, 'plugin.pid'),
      )}\nwait\n`,
      { mode: 0o755 },
    );

    const composeModule = new URL('../src/docker/docker.ts', import.meta.url).href;
    const processModule = new URL('../src/infrastructure/process/runner.ts', import.meta.url).href;
    await Deno.writeTextFile(
      join(root, 'owner.ts'),
      `
    import { createCompose, createDocker } from ${JSON.stringify(composeModule)};
    import { RunComposeService } from ${JSON.stringify(new URL('../src/docker/operations/runComposeService.ts', import.meta.url).href)};
    import { createProcessRunner } from ${JSON.stringify(processModule)};
    import { resultOf } from ${JSON.stringify(new URL('./helpers/result.ts', import.meta.url).href)};
    setTimeout(() => Deno.exit(0), 6000);
    const controller = new AbortController();
    if (${JSON.stringify(phase)} === 'pre-create') setTimeout(() => controller.abort(), 100);
    if (${JSON.stringify(phase)} === 'cleanup') resultOf(() => createDocker({ runner: createProcessRunner(), signal: controller.signal }).command(['rm', '--force', 'app']));
    else if (${JSON.stringify(phase)} === 'direct') createProcessRunner().run({ executable: ${JSON.stringify(join(bin, 'docker'))}, argv: ['info'], cwd: Deno.cwd(), env: Deno.env.toObject(), stdin: 'closed', output: 'capture', timeoutMs: 5000, signal: controller.signal, parentBound: false, group: false });
    else resultOf(() => RunComposeService.execute({ compose: createCompose({ runner: createProcessRunner(), signal: controller.signal }), invocation: { environment: Deno.env.toObject(), directory: Deno.cwd() }, service: 'web', command: [], environment: {}, labels: {}, container: 'step', interactive: ${JSON.stringify(phase)} === 'inherited', timeoutMs: 120000, beforeInterrupt: async () => { await Deno.writeTextFile('waiting', 'yes'); await new Promise(done => setTimeout(done, 3000)); } }));
  `,
    );

    const owner = new Deno.Command(Deno.execPath(), {
      args: [
        'run',
        '--no-check',
        '-A',
        '--config',
        new URL('../deno.json', import.meta.url).pathname,
        join(root, 'owner.ts'),
      ],
      cwd: root,
      env: {
        ...Deno.env.toObject(),
        PATH: `${bin}:/usr/bin:/bin`,
      },
      stdin: 'null',
      stdout: 'null',
      stderr: 'null',
    }).spawn();

    const pause = (ms: number) =>
      new Promise((done) => {
        setTimeout(done, ms);
      });

    const stat = async (pid: number) => {
      const result = await new Deno.Command('/bin/sh', {
        args: ['-c', 'cat "/proc/$1/stat" 2>/dev/null', 'app', String(pid)],
        stdout: 'piped',
        stderr: 'null',
      }).output();

      return result.success ? new TextDecoder().decode(result.stdout) : '';
    };

    const exists = async (pid: number) => Boolean(await stat(pid));
    let composePid = 0;
    let pluginPid = 0;
    let group = 0;
    let killed = false;
    let owned = false;

    try {
      const parent = Number((await stat(owner.pid)).split(') ')[1].split(' ')[1]);
      assertEquals(parent, Deno.pid);
      owned = true;
      const readyUntil = Date.now() + 3000;

      while (!composePid && Date.now() < readyUntil) {
        composePid = Number(await Deno.readTextFile(join(root, 'compose.pid')).catch(() => ''));

        if (!composePid) {
          await pause(20);
        }
      }

      assert(composePid > 0, 'compose fixture did not start');

      while (
        (!pluginPid ||
          (phase === 'pre-create' &&
            !(await Deno.stat(join(root, 'waiting')).catch(() => null)))) &&
        Date.now() < readyUntil
      ) {
        pluginPid = Number(await Deno.readTextFile(join(root, 'plugin.pid')).catch(() => ''));
        await pause(20);
      }

      assert(pluginPid > 0);
      group = Number((await stat(composePid)).split(') ')[1].split(' ')[2]);
      assertEquals(Number((await stat(pluginPid)).split(') ')[1].split(' ')[2]), group);
      assert(group > 1);

      if (phase === 'pre-create') {
        assert(await Deno.stat(join(root, 'waiting')));
      }

      let ancestor = composePid;

      while (ancestor !== owner.pid && ancestor > 1) {
        ancestor = Number((await stat(ancestor)).split(') ')[1].split(' ')[1]);
      }

      assertEquals(ancestor, owner.pid);
      owner.kill('SIGKILL');
      killed = true;
      await owner.status;
      const until = Date.now() + 1000;

      while (((await exists(composePid)) || (await exists(pluginPid))) && Date.now() < until) {
        await pause(20);
      }

      assertEquals(await exists(composePid), false, 'compose client survived the killed owner');
      assertEquals(await exists(pluginPid), false, 'compose plugin survived the killed owner');
      const members: number[] = [];

      for await (const entry of Deno.readDir('/proc')) {
        if (/^\d+$/.test(entry.name)) {
          const record = await stat(Number(entry.name));

          if (record && Number(record.split(') ')[1].split(' ')[2]) === group) {
            members.push(Number(entry.name));
          }
        }
      }

      assertEquals(members, [], 'compose process group survived');
    } finally {
      if (!killed && owned) {
        try {
          owner.kill('SIGKILL');
        } catch {
          /* Already exited. */
        }
      }

      await owner.status;
      // Join the finite fixture even when the red assertion finds the orphan. Never signal it
      // after it has ceased to be our descendant.
      const until = Date.now() + 4000;

      while (
        ((composePid && (await exists(composePid))) || (pluginPid && (await exists(pluginPid)))) &&
        Date.now() < until
      ) {
        await pause(20);
      }

      assert(
        !composePid || !(await exists(composePid)),
        'compose fixture exceeded its own deadline',
      );

      await Deno.remove(root, { recursive: true });
    }
  });
}

cleanTest('cleanup proof bounds an unresponsive events watch by the cleanup deadline', async () => {
  const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
  let pending: Promise<Awaited<ReturnType<ProcessRunner['run']>>> | undefined;
  let answered = false;
  let answer = () => {};

  let limit: number | undefined;

  const runner: ProcessRunner = {
    run(request) {
      if (request.argv[0] === 'system') {
        pending = new Promise((resolve) => {
          answer = () => {
            answered = true;
            resolve(outcome());
          };

          limit = setTimeout(answer, 10_000);
        });

        return pending;
      }

      return stack.runner.run(request);
    },
  };

  const result = await runAce({
    args: ['run', 'test', '--json'],
    cwd: await project('events-bound'),
    runner,
    cleanupTimeoutMs: 500,
  });

  const waitedForTheWatch = answered;
  clearTimeout(limit);
  answer();
  await pending;
  assertEquals(waitedForTheWatch, false);
  assertEquals(result.code, 6, result.stdout);
  assertEquals(JSON.parse(result.stdout).report.cleanupComplete, false);
});

cleanTest('cleanup proof promptly reaps an events client that ignores TERM', async () => {
  const event = `HTTP/1.0 200 OK\r\n\r\n${JSON.stringify({
    Action: 'create',
    Actor: {
      ID: 'id-web',
      Attributes: {
        name: 'app-web',
        'com.docker.compose.project': 'app',
        'dev.ace.operation': 'run',
      },
    },
  })}\n`;

  const processRunner = createProcessRunner();

  const runner: ProcessRunner = {
    run(request) {
      return processRunner.run({
        ...request,
        executable: Deno.execPath(),
        argv: [
          'eval',
          '--no-config',
          `Deno.addSignalListener('SIGTERM', () => {}); setTimeout(() => Deno.exit(0), 1500); Deno.stdout.writeSync(new TextEncoder().encode(${JSON.stringify(
            event,
          )}));`,
        ],
      });
    },
  };

  const watch = createDocker({ runner, signal: new AbortController().signal }).watchCreates(
    'app-web',
    WATCH_LABELS,
    { 'dev.ace.standin': 'true' },
  );

  const start = Date.now();

  try {
    await watch.created;
    assertEquals(await watch.stop(), true);
    assert(
      Date.now() - start < 1000,
      'the observer kept cleanup waiting for an unrelated TERM grace',
    );
  } finally {
    await watch.stop();
  }
});

// Docker 29.8 answers the HTTP/1.0 events request with a chunked HTTP/1.1 response.
cleanTest('the events watch reads a chunked response', async () => {
  const create = (id: string, name: string) =>
    `${JSON.stringify({
      Action: 'create',
      Actor: {
        ID: id,
        Attributes: { name, 'com.docker.compose.project': 'app', 'dev.ace.operation': 'run' },
      },
    })}\n`;

  const unrelated = create('id-other', 'app-other');
  const wanted = create('id-web', 'app-web');
  const size = (text: string) => new TextEncoder().encode(text).length.toString(16);

  const response =
    'HTTP/1.1 200 OK\r\nContent-Type: application/jsonl\r\nTransfer-Encoding: chunked\r\nServer: Docker/29.8.2\r\n\r\n' +
    `${size(unrelated)}\r\n${unrelated}\r\n${size(wanted)}\r\n${wanted}\r\n`;

  const processRunner = createProcessRunner();

  const runner: ProcessRunner = {
    run(request) {
      return processRunner.run({
        ...request,
        executable: Deno.execPath(),
        argv: [
          'eval',
          '--no-config',
          `Deno.stdout.writeSync(new TextEncoder().encode(${JSON.stringify(
            response,
          )})); setTimeout(() => {}, 5000);`,
        ],
      });
    },
  };

  const watch = createDocker({ runner, signal: new AbortController().signal }).watchCreates(
    'app-web',
    WATCH_LABELS,
    { 'dev.ace.standin': 'true' },
  );

  try {
    assertEquals(await watch.ready, true);
    await watch.created;
    assertEquals(watch.id, 'id-web');
    assertEquals(watch.healthy, true);
    assertEquals(await watch.stop(), true);
  } finally {
    await watch.stop();
  }
});

cleanTest('cleanup proof reports a failed events watch as incomplete', async () => {
  const stack = fakeStack({
    runOutcome: { cancelled: true },
    failDocker: { verb: 'events', exitCode: 1, stderr: 'events unavailable' },
  });

  const result = await runAce({
    args: ['run', 'test', '--json'],
    cwd: await project('events-failed'),
    runner: stack.runner,
  });

  assertEquals(result.code, 6, result.stdout);
  assertEquals(JSON.parse(result.stdout).report.cleanupComplete, false);
  assert(
    JSON.parse(result.stdout).result.errors.some(
      ({ id }: { id: string }) => id === 'cleanup_incomplete',
    ),
  );
});

cleanTest(
  'cleanup proof waits for a create after three seconds before ending a live client',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
    let created = false;
    let interruptedAfterCreate = false;
    let watchOpenBeforeCleanup = false;

    const runner: ProcessRunner = {
      async run(request) {
        if (request.argv[0] !== 'compose' || composeTail(request.argv)[0] !== 'run') {
          return stack.runner.run(request);
        }

        const { argv } = request;
        const name = argv[argv.indexOf('--name') + 1];

        const appearance = new Promise<void>((resolve) => {
          setTimeout(() => {
            created = true;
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

            resolve();
          }, 3000);
        });

        const hook = (
          request as ProcessRequest & {
            beforeInterrupt?: (exited: Promise<unknown>) => Promise<void>;
          }
        ).beforeInterrupt;

        // The fixture's client exits by itself after four seconds at the latest.
        let timer: number | undefined;

        const exited = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4000);
        });

        try {
          await hook?.(exited);
          interruptedAfterCreate = created;
          watchOpenBeforeCleanup = !stack.requests.find(({ argv: args }) => args[0] === 'system')
            ?.signal.aborted;

          await within('the container to appear', appearance);
        } finally {
          clearTimeout(timer);
        }

        return stack.runner.run(request);
      },
    };

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('events-live'),
      runner,
    });

    assert(interruptedAfterCreate, 'the client was ended before its create event');
    assert(watchOpenBeforeCleanup, 'the watch must retain destroy events through cleanup');

    assertEquals(result.code, 130, result.stdout);
    assertEquals([...stack.containers.keys()], []);
    assertEquals(JSON.parse(result.stdout).report.cleanupComplete, true);
    const events = stack.requests.findIndex(({ argv }) => argv[0] === 'system');

    const run = stack.requests.findIndex(
      ({ argv }) => argv[0] === 'compose' && composeTail(argv)[0] === 'run',
    );

    assert(events >= 0 && events < run);
  },
);

cleanTest('cleanup proof never removes a replacement by its reusable name', async () => {
  const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
  let replacement = '';

  const runner: ProcessRunner = {
    async run(request) {
      const result = await stack.runner.run(request);

      if (request.argv[0] === 'create' && result.exitCode === 0) {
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

cleanTest(
  'cleanup proof removes a witnessed create before an ordinary failure completes',
  async () => {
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
            }, 800);
          });
        }

        await pending;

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
    assert(stack.requests.some(({ argv }) => argv[0] === 'rm'));
  },
);

cleanTest(
  'cleanup proof removes a labelled stand-in even when create throws after creation',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);

        if (request.argv[0] === 'create' && result.exitCode === 0) {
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
  'cleanup proof bounds a single Docker call by the remaining injected deadline',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
    let requestSeen: ProcessRequest | undefined;
    let unresponsive: Promise<unknown> = Promise.resolve();

    const runner: ProcessRunner = {
      async run(request) {
        if (request.argv[0] === 'create') {
          requestSeen = request;
          // An unresponsive adapter still has a finite fixture deadline.
          unresponsive = new Promise((resolve) => {
            setTimeout(resolve, 1100);
          });

          await unresponsive;

          return outcome({ exitCode: 1 });
        }

        return stack.runner.run(request);
      },
    };

    const start = Date.now();

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('deadline'),
      runner,
      cleanupTimeoutMs: 500,
    });

    const elapsed = Date.now() - start;
    // Join the fixture's own timer before ending the test, however late the call started.
    await unresponsive;

    assert(elapsed < 1000, `cleanup took ${elapsed}ms`);
    assert(requestSeen && requestSeen.timeoutMs !== null && requestSeen.timeoutMs <= 500);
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

for (const command of ['run', 'down']) {
  cleanTest(
    `cleanup proof ${command} recovers a dead run and ${command === 'down' ? 'cancels' : 'preserves'} a live run`,
    async () => {
      const cwd = await project(`dead-${command}`);
      const stack = fakeStack();
      const root = await Deno.makeTempDir({ dir: testRoot });
      const deadPath = join(root, `r-${crypto.randomUUID().slice(0, 8)}.sock`);
      const dead = Deno.listen({ transport: 'unix', path: deadPath });
      dead.close();
      const previous = Deno.env.get('ACE_SLOTS_DIR');
      Deno.env.set('ACE_SLOTS_DIR', root);
      let cancelled = false;

      const live = await Open.execute({
        registration: {
          project: 'app-unused',
          task: 'test',
          cancel: () => {
            cancelled = true;
            stack.containers.delete('app-live');
            live.close(false);
          },
        },
      });

      const livePath = live.path;

      const runner: ProcessRunner = {
        async run(request) {
          const result = await stack.runner.run(request);

          if (composeTail(request.argv)[0] === 'config') {
            const own = request.argv[request.argv.indexOf('--project-name') + 1];

            for (const [name, projectName, labels] of [
              ['app-dead', own, { 'dev.ace.operation': 'old', 'dev.ace.owner': deadPath }],
              ['app-live', own, { 'dev.ace.operation': 'live', 'dev.ace.owner': livePath }],
              ['app-foreign', 'app', { 'dev.ace.operation': 'old', 'dev.ace.owner': deadPath }],
              ['app-unlabelled', own, {}],
            ] as const) {
              stack.containers.set(name, {
                name,
                project: projectName,
                labels,
                service: '',
                status: 'running',
                hostPorts: {},
              });
            }
          }

          return result;
        },
      };

      try {
        const result = await runAce({
          args: command === 'run' ? ['run', 'test', '--json'] : ['down', '--force', '--json'],
          cwd,
          runner,
        });

        assertEquals(result.code, 0, result.stdout);
        assertEquals(cancelled, command === 'down');
        assert(
          stack.requests.some(({ argv }) => argv[0] === 'rm' && argv.at(-1) === 'cid-app-dead'),
        );

        assert(
          !stack.requests.some(
            ({ argv }) =>
              argv[0] === 'rm' &&
              ['cid-app-live', 'cid-app-foreign', 'cid-app-unlabelled'].includes(argv.at(-1)!),
          ),
        );
      } finally {
        if (!cancelled) {
          await live.close(false);
        }

        if (previous === undefined) {
          Deno.env.delete('ACE_SLOTS_DIR');
        } else {
          Deno.env.set('ACE_SLOTS_DIR', previous);
        }

        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

// Docker's own requests about containers, as `[verb, last argument]`.
const containerCalls = (requests: ProcessRequest[]) =>
  requests
    .filter(({ argv }) => ['rm', 'ps'].includes(argv[0]) || argv[1] === 'inspect')
    .filter(({ argv }) => argv[0] !== 'image')
    .map(({ argv }) => [argv[0] === 'container' ? 'inspect' : argv[0], argv.at(-1)]);

const removals = (requests: ProcessRequest[]) =>
  requests.filter(({ argv }) => argv[0] === 'rm').map(({ argv }) => argv);

// The labels each site checks before it removes a container, pinned as they are today.
cleanTest(
  'stand-in recovery keeps one with no operation label and reports one Docker is already removing',
  async () => {
    const cwd = await project('standin-labels');
    const stack = fakeStack();
    let planted = false;

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);

        if (composeTail(request.argv)[0] === 'config' && !planted) {
          planted = true;
          const own = request.argv[request.argv.indexOf('--project-name') + 1];

          for (const [name, status, labels] of [
            ['app-held', 'created', { 'dev.ace.standin': 'true', 'dev.ace.operation': 'old' }],
            ['app-no-operation', 'created', { 'dev.ace.standin': 'true' }],
            ['app-removing', 'removing', { 'dev.ace.standin': 'true', 'dev.ace.operation': 'old' }],
          ] as const) {
            stack.containers.set(name, {
              name,
              project: own,
              labels,
              service: '',
              status,
              hostPorts: {},
            });
          }
        }

        return result;
      },
    };

    const result = await runAce({ args: ['run', 'test', '--json'], cwd, runner });
    const data = JSON.parse(result.stdout);

    assertEquals(removals(stack.requests), [
      ['rm', '--force', 'cid-app-held'],
      ['rm', '--force', 'cid-app-removing'],
    ]);

    assertEquals([...stack.containers.keys()], ['app-no-operation', 'app-removing']);
    assertEquals(result.code, 6, result.stdout);
    assertEquals(data.result.errors, [{ id: 'cleanup_incomplete' }]);
    assertEquals(data.report.cleanupComplete, false);
    assertEquals(data.report.cleanupPending, ['/app-removing']);
  },
);

cleanTest(
  'dead-run recovery keeps a container with no owner label and one whose labels change before removal',
  async () => {
    const cwd = await project('dead-labels');
    const stack = fakeStack();
    const root = await Deno.makeTempDir({ dir: testRoot });
    const deadPath = join(root, `r-${crypto.randomUUID().slice(0, 8)}.sock`);
    const dead = Deno.listen({ transport: 'unix', path: deadPath });
    dead.close();
    const previous = Deno.env.get('ACE_SLOTS_DIR');
    Deno.env.set('ACE_SLOTS_DIR', root);
    let planted = false;
    let recovering = false;

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);

        if (composeTail(request.argv)[0] === 'config' && !planted) {
          planted = true;
          const own = request.argv[request.argv.indexOf('--project-name') + 1];

          for (const [name, labels] of [
            ['app-dead', { 'dev.ace.operation': 'old', 'dev.ace.owner': deadPath }],
            ['app-no-owner', { 'dev.ace.operation': 'old' }],
            ['app-changing', { 'dev.ace.operation': 'old', 'dev.ace.owner': deadPath }],
          ] as const) {
            stack.containers.set(name, {
              name,
              project: own,
              labels,
              service: '',
              status: 'running',
              hostPorts: {},
            });
          }
        }

        // The fake lists every container of the project, so stand-in recovery looks at it too.
        recovering ||= request.argv[0] === 'ps' && request.argv.includes('label=dev.ace.operation');

        // Between the first look, by the listed name, and the second, by ID.
        if (recovering && request.argv[1] === 'inspect' && request.argv.at(-1) === 'app-changing') {
          stack.containers.get('app-changing')!.labels = {
            'dev.ace.operation': 'new',
            'dev.ace.owner': deadPath,
          };
        }

        return result;
      },
    };

    try {
      const result = await runAce({ args: ['run', 'test', '--json'], cwd, runner });

      assertEquals(result.code, 0, result.stdout);
      // The last one is the name holder of the task's own step.
      assertEquals(removals(stack.requests), [
        ['rm', '--force', 'cid-app-dead'],
        ['rm', '--force', 'standin-1'],
      ]);

      assertEquals([...stack.containers.keys()], ['app-no-owner', 'app-changing']);
    } finally {
      if (previous === undefined) {
        Deno.env.delete('ACE_SLOTS_DIR');
      } else {
        Deno.env.set('ACE_SLOTS_DIR', previous);
      }

      await Deno.remove(root, { recursive: true });
    }
  },
);

// Before each run of an invocation had a label of its own, the label was the invocation alone.
for (const command of ['run', 'down']) {
  cleanTest(
    `${command} recovers the containers an earlier Ace left with the invocation alone as their label`,
    async () => {
      const cwd = await project(`old-label-${command}`);
      const stack = fakeStack();
      const root = await Deno.makeTempDir({ dir: testRoot });
      const deadPath = join(root, `r-${crypto.randomUUID().slice(0, 8)}.sock`);
      const dead = Deno.listen({ transport: 'unix', path: deadPath });
      dead.close();
      const previous = Deno.env.get('ACE_SLOTS_DIR');
      Deno.env.set('ACE_SLOTS_DIR', root);
      const invocation = '6f2b1c3e-0a4d-4e5f-8a7b-9c0d1e2f3a4b';
      let planted = false;

      const runner: ProcessRunner = {
        async run(request) {
          const result = await stack.runner.run(request);

          if (composeTail(request.argv)[0] === 'config' && !planted) {
            planted = true;
            const own = request.argv[request.argv.indexOf('--project-name') + 1];

            for (const [name, status, labels] of [
              [
                'app-old-step',
                'running',
                {
                  'dev.ace.operation': invocation,
                  'dev.ace.owner': deadPath,
                  'dev.ace.task': 'test',
                },
              ],
              [
                'app-old-holder',
                'created',
                { 'dev.ace.operation': invocation, 'dev.ace.standin': 'true' },
              ],
            ] as const) {
              stack.containers.set(name, {
                name,
                project: own,
                labels,
                service: '',
                status,
                hostPorts: {},
              });
            }
          }

          return result;
        },
      };

      try {
        const result = await runAce({
          args: command === 'run' ? ['run', 'test', '--json'] : ['down', '--force', '--json'],
          cwd,
          runner,
        });

        assertEquals(result.code, 0, result.stdout);
        assertEquals(
          removals(stack.requests),
          command === 'run'
            ? [
                ['rm', '--force', 'cid-app-old-holder'],
                ['rm', '--force', 'cid-app-old-step'],
                ['rm', '--force', 'standin-1'],
              ]
            : [
                ['rm', '--force', 'cid-app-old-holder'],
                ['rm', '--force', 'cid-app-old-step'],
              ],
        );

        assertEquals(
          [...stack.containers.keys()].filter((name) => name.startsWith('app-old-')),
          [],
        );
      } finally {
        if (previous === undefined) {
          Deno.env.delete('ACE_SLOTS_DIR');
        } else {
          Deno.env.set('ACE_SLOTS_DIR', previous);
        }

        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

cleanTest(
  'a name claim whose answer was lost does not remove a replacement with no stand-in label',
  async () => {
    const stack = fakeStack({ runOutcome: { cancelled: true }, runLeavesNothing: true });
    let name = '';
    let operation = '';

    const runner: ProcessRunner = {
      async run(request) {
        const result = await stack.runner.run(request);
        const { argv } = request;

        if (argv[0] === 'create' && result.exitCode === 0) {
          name = argv[argv.indexOf('--name') + 1];

          const labels = Object.fromEntries(
            argv.flatMap((value, index) =>
              argv[index - 1] === '--label' ? [value.split('=')] : [],
            ),
          );

          operation = labels['dev.ace.operation'];

          // Under the stand-in's name, with the run's labels but not the stand-in's, and with no
          // create event: the watch would take it for the step's own container.
          Map.prototype.set.call(stack.containers, name, {
            name,
            project: labels['com.docker.compose.project'],
            service: 'web',
            status: 'running',
            hostPorts: {},
            labels: { 'dev.ace.operation': labels['dev.ace.operation'] },
          });

          throw new Error('create response lost');
        }

        return result;
      },
    };

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('claim-replaced'),
      runner,
    });

    const data = JSON.parse(result.stdout);
    const created = stack.requests.findIndex(({ argv }) => argv[0] === 'create');

    // The claim looks by name and removes nothing; the sweep at the end of the run, which checks
    // the project and the operation only, removes it.
    assertEquals(containerCalls(stack.requests.slice(created + 1)), [
      ['inspect', name],
      ['ps', `label=dev.ace.operation=${operation}`],
      ['inspect', name],
      ['rm', `cid-${name}`],
    ]);

    assertEquals(removals(stack.requests), [['rm', '--force', `cid-${name}`]]);
    assertEquals(result.code, 6, result.stdout);
    assertEquals(data.report.cleanupComplete, false);
    assertEquals(data.report.cleanupPending, [name]);
    assertEquals([...stack.containers.keys()], []);
  },
);

cleanTest(
  'cleanup proof keeps a witnessed container whose operation label changed, and is incomplete',
  async () => {
    const stack = fakeStack({
      runOutcome: { cancelled: true },
      runLeavesNothing: true,
      onRun: ({ operation, project: owner, name }, containers) => {
        const container = {
          name,
          project: owner,
          service: 'web',
          status: 'running',
          hostPorts: {},
          labels: { 'dev.ace.operation': operation },
        };

        // Created as the step's own, so the watch has its ID; then its label is another run's.
        containers.set(name, container);
        container.labels = { 'dev.ace.operation': 'changed' };
      },
    });

    const result = await runAce({
      args: ['run', 'test', '--json'],
      cwd: await project('witnessed-relabelled'),
      runner: stack.runner,
    });

    const data = JSON.parse(result.stdout);
    const [name] = [...stack.containers.keys()];

    assertEquals(removals(stack.requests), []);
    assertEquals(stack.containers.get(name)?.labels, { 'dev.ace.operation': 'changed' });
    assert(
      stack.requests.some(({ argv }) => argv[1] === 'inspect' && argv.at(-1) === `cid-${name}`),
    );

    assertEquals(result.code, 6, result.stdout);
    assertEquals(data.report.cleanupComplete, false);
    assertEquals(data.report.cleanupPending, [name]);
  },
);

for (const interrupted of [false, true]) {
  cleanTest(
    `a ${interrupted ? 'killed' : 'naturally exited'} pull client needs no available image`,
    async () => {
      const stack = fakeStack({
        failCompose: { verb: 'run', exitCode: 1, stderr: 'image pull failed' },
        images: [],
      });

      const runner: ProcessRunner = {
        run(request) {
          if (
            interrupted &&
            request.argv[0] === 'compose' &&
            composeTail(request.argv)[0] === 'run'
          ) {
            request.onInterrupt?.();
          }

          return stack.runner.run(request);
        },
      };

      const started = Date.now();

      const result = await runAce({
        args: ['run', 'test', '--json'],
        cwd: await project(interrupted ? 'pull-killed' : 'pull-exited'),
        runner,
        cleanupTimeoutMs: 1200,
      });

      const data = JSON.parse(result.stdout);
      assertEquals(result.code, interrupted ? 6 : 5, result.stdout);
      assertEquals(data.report.cleanupComplete, !interrupted);
      assertEquals(
        data.result.errors.some(({ id }: { id: string }) => id === 'cleanup_incomplete'),
        interrupted,
      );

      if (!interrupted) {
        assert(Date.now() - started < 1000, 'natural pull failure waited for cleanup deadline');
        assertEquals(stack.requests.filter(({ argv }) => argv[0] === 'create').length, 0);
      }

      assertEquals(stack.containers.size, 0);
    },
  );
}

cleanTest('a run owner rejects a slot folder too long for a socket path', async () => {
  const root = await Deno.makeTempDir({ dir: testRoot });
  const previous = Deno.env.get('ACE_SLOTS_DIR');
  Deno.env.set('ACE_SLOTS_DIR', join(root, 'long'.repeat(30)));

  try {
    const rejection = await assertRejects(
      () =>
        Open.execute({ registration: { project: 'app-unused', task: 'test', cancel: () => {} } }),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'slot_pool_unusable', reason: 'path_too_long' }]);
  } finally {
    if (previous === undefined) {
      Deno.env.delete('ACE_SLOTS_DIR');
    } else {
      Deno.env.set('ACE_SLOTS_DIR', previous);
    }
  }
});
