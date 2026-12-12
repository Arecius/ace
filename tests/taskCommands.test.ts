import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { composeTail, fakeStack, serviceImage } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  listTree,
  runAce,
  testRoot,
} from './helpers/derivedProject.ts';

const composeProject = await fixtureProjectName('task');

const tasks = [
  'tasks: {',
  '  migrate: { service: web, requires: [store], argv: [migrate], environmentFiles: [.env.task], environment: { MODE: test, PRICE: "$5" } },',
  '  seed: { service: web, requires: [store], dependsOn: [migrate], argv: [seed] },',
  '  fails: { service: web, argv: [fail] },',
  '  console: { service: web, interactive: true, argv: [sh] },',
  '  shell: { service: web, mode: exec, interactive: true, argv: [sh], environment: { LEVEL: "2" } },',
  '  wrapped: { service: web, dependsOn: [console], argv: [wrapped] },',
  '  test: { service: web, argv: [deno, task, test], targetedArgv: [deno, test], forwardArgs: append },',
  '  inspect: { service: web, mode: exec, argv: [ls], environment: { A: "1" } },',
  '}',
].join(' ');

async function fixture(name = 'task') {
  const created = await createProject(name, [tasks]);
  await Deno.writeTextFile(join(created.project, '.env.task'), 'FROM_FILE=yes\nMODE=file\n');

  return created;
}

const web = {
  name: `${composeProject}-web-1`,
  project: composeProject,
  service: 'web',
  status: 'running',
  hostPorts: { '80/tcp': '38080' },
};

function lifecycle(requests: ProcessRequest[]) {
  return requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');
}

const files = (project: string) => [
  'compose',
  '-f',
  join(project, 'compose.yaml'),
  '--project-directory',
  project,
  '--project-name',
  composeProject,
];

Deno.test('ace run --json names the images a task built `taskBuilds`, not `builds`', async () => {
  const { project } = await fixture('taskbuilds');
  const stack = fakeStack({ remoteBuilds: ['web'] });

  const { code, stdout } = await runAce({
    args: ['run', 'migrate', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);

  const data = envelope(stdout).result.data as Record<string, unknown>;

  assertEquals(
    (data.taskBuilds as { service: string; outcome: string }[]).map(({ service, outcome }) => [
      service,
      outcome,
    ]),
    [['web', 'unshared']],
  );

  assertEquals(Object.keys(data), ['task', 'completed', 'taskBuilds']);
  assertEquals('builds' in data, false);
});

Deno.test(
  'ace run <task> runs compose run with the derived project name and -e flags',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['run', 'migrate', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals(envelope(stdout).result.data, { task: 'migrate', completed: ['migrate'] });
    assertEquals(envelope(stdout).operation, 'Tasks.Run');

    const [prerequisites, run] = lifecycle(stack.requests);

    assertEquals(prerequisites.argv, [...files(project), 'up', '-d', '--wait', 'store']);

    const label = run.argv.find((entry) => entry.startsWith('dev.ace.operation='));

    const owner = run.argv.find((entry) => entry.startsWith('dev.ace.owner='));

    assert(label);
    assert(owner);
    assertEquals(run.parentBound, true);
    assertEquals(run.group, true);
    assertEquals(run.argv, [
      ...files(project),
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '-e',
      'FROM_FILE=yes',
      '-e',
      'MODE=test',
      '-e',
      'PRICE=$5',
      '--label',
      label,
      '--label',
      owner,
      '--label',
      'dev.ace.task=migrate',
      '--name',
      `${composeProject}-web-${label.slice('dev.ace.operation='.length)}-1`,
      'web',
      'migrate',
    ]);

    assertEquals(
      [run.stdin, run.output, run.timeoutMs, run.cwd],
      ['closed', 'stream', 600000, project],
    );
  },
);

Deno.test('ace run <task> starts the stack, then runs the dependency and the task', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  assertEquals(
    (await runAce({ args: ['run', 'seed'], cwd: project, runner: stack.runner })).code,
    0,
  );

  assert(
    lifecycle(stack.requests)
      .filter((request) => composeTail(request.argv)[0] === 'run')
      .every((request) => request.argv.includes('dev.ace.task=seed')),
  );

  assertEquals(
    lifecycle(stack.requests).map((r) => composeTail(r.argv).slice(0, 3)),
    [
      ['up', '-d', '--wait'],
      ['run', '--rm', '--no-deps'],
      ['run', '--rm', '--no-deps'],
    ],
  );
});

Deno.test('ace task is no longer a command: it is invalid input and runs nothing', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['task', 'seed', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }]);
  assertEquals(stack.requests, []);
});

Deno.test('a dependency runs once, first, and its failure halts the dependent', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ runOutcome: { exitCode: 7 } });

  const { code, stdout } = await runAce({
    args: ['run', 'seed', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 5);
  assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);
  assertEquals(lifecycle(stack.requests).filter((r) => composeTail(r.argv)[0] === 'run').length, 1);
});

Deno.test('forwarded arguments use targetedArgv and only for append tasks', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  assertEquals(
    (
      await runAce({
        args: ['run', 'test', '--', '--filter', 'x'],
        cwd: project,
        runner: stack.runner,
      })
    ).code,
    0,
  );

  assertEquals(lifecycle(stack.requests).at(-1)?.argv.slice(-5), [
    'web',
    'deno',
    'test',
    '--filter',
    'x',
  ]);

  const refused = fakeStack();

  const result = await runAce({
    args: ['run', 'migrate', '--json', '--', 'x'],
    cwd: project,
    runner: refused.runner,
  });

  assertEquals(result.code, 2);
  assertEquals(envelope(result.stdout).result.errors, [{ id: 'task_arguments_not_allowed' }]);
  assertEquals(lifecycle(refused.requests), []);
});

Deno.test('an unknown task is task_unknown before any compose call', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['run', 'nope', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'task_unknown' }]);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test('ace run without an action lists the declared tasks without effect', async () => {
  const { project } = await fixture('tasklist');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['run', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, [
    { name: 'console', mode: 'run', interactive: true },
    { name: 'fails', mode: 'run', interactive: false },
    { name: 'inspect', mode: 'exec', interactive: false },
    { name: 'migrate', mode: 'run', interactive: false },
    { name: 'seed', mode: 'run', interactive: false },
    { name: 'shell', mode: 'exec', interactive: true },
    { name: 'test', mode: 'run', interactive: false },
    { name: 'wrapped', mode: 'run', interactive: false },
  ]);

  // Reading the manifest only: no Docker call at all.
  assertEquals(stack.requests, []);
});

Deno.test('an interactive run has no -T, inherits the terminal and has no deadline', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  assertEquals(
    (await runAce({ args: ['run', 'console'], cwd: project, runner: stack.runner })).code,
    0,
  );

  const run = lifecycle(stack.requests).at(-1) as ProcessRequest;

  assertEquals(run.argv.includes('-T'), false);
  assertEquals([run.stdin, run.output, run.timeoutMs], ['inherit', 'inherit', null]);
});

Deno.test(
  'interactive tasks refuse --json, directly or as a dependency, before running',
  async () => {
    const { project } = await fixture();

    for (const task of ['console', 'wrapped']) {
      const stack = fakeStack();

      const { code, stdout } = await runAce({
        args: ['run', task, '--json'],
        cwd: project,
        runner: stack.runner,
      });

      assertEquals(code, 2, task);
      assertEquals(envelope(stdout).result.errors, [{ id: 'interactive_json_not_allowed' }], task);
      assertEquals(lifecycle(stack.requests), [], task);
    }
  },
);

Deno.test('an exec-mode task passes its environment with -e on compose exec', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ containers: [web] });
  const { code } = await runAce({ args: ['run', 'inspect'], cwd: project, runner: stack.runner });

  assertEquals(code, 0);
  assertEquals(lifecycle(stack.requests).at(-1)?.argv, [
    ...files(project),
    'exec',
    '-T',
    '-e',
    'A=1',
    'web',
    'ls',
  ]);

  const interactive = fakeStack({ containers: [web] });

  assertEquals(
    (await runAce({ args: ['run', 'shell'], cwd: project, runner: interactive.runner })).code,
    0,
  );

  const exec = lifecycle(interactive.requests).at(-1) as ProcessRequest;

  assertEquals(exec.argv, [...files(project), 'exec', '-e', 'LEVEL=2', 'web', 'sh']);
  assertEquals([exec.stdin, exec.output, exec.timeoutMs], ['inherit', 'inherit', null]);
});

Deno.test(
  'ace exec runs the forwarded argv in the running service of the derived project',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack({ containers: [web] });

    const { code, stdout } = await runAce({
      args: ['exec', 'web', '--json', '--', 'ls', '-la'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals(envelope(stdout).result.data, { service: 'web' });
    assertEquals(lifecycle(stack.requests).at(-1)?.argv, [
      ...files(project),
      'exec',
      '-T',
      'web',
      'ls',
      '-la',
    ]);
  },
);

Deno.test('ace exec needs a running target and a declared service', async () => {
  const { project } = await fixture();
  const idle = fakeStack();

  const notRunning = await runAce({
    args: ['exec', 'web', '--json', '--', 'ls'],
    cwd: project,
    runner: idle.runner,
  });

  assertEquals(notRunning.code, 3);
  assertEquals(envelope(notRunning.stdout).result.errors, [{ id: 'target_not_running' }]);

  const unknown = await runAce({
    args: ['exec', 'ghost', '--json', '--', 'ls'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(unknown.stdout).result.errors, [{ id: 'service_unknown' }]);
});

Deno.test('ace plan task prints the plan from the derived context and runs nothing', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['plan', 'task', 'migrate', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, {
    tasks: [
      {
        id: 'migrate',
        service: 'web',
        mode: 'run',
        interactive: false,
        argv: ['migrate'],
        prerequisites: ['store'],
        parallel: null,
      },
    ],
    shardSetup: null,
    shardTeardown: null,
    builds: [],
    repositories: [],
    startupRoots: ['web', 'store'],
  });

  assertEquals(lifecycle(stack.requests), []);
});

Deno.test(
  'an interrupted task removes only its own container and keeps the interruption',
  async () => {
    const { project } = await fixture();

    for (const [runOutcome, errors, code] of [
      [{ timedOut: true }, [{ id: 'operation_timeout' }], 124],
      [{ cancelled: true }, [{ id: 'operation_cancelled' }], 130],
    ] as const) {
      const stack = fakeStack({
        runOutcome,
        containers: [web],
      });

      const result = await runAce({
        args: ['run', 'fails', '--json'],
        cwd: project,
        runner: stack.runner,
      });

      assertEquals(result.code, code);
      assertEquals(envelope(result.stdout).result.errors, [...errors]);
      assertEquals([...stack.containers.keys()], [web.name]);
    }
  },
);

Deno.test('a task container that cannot be removed is cleanup_incomplete with exit 6', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ runOutcome: { timedOut: true }, failRemove: true });

  const { code, stdout } = await runAce({
    args: ['run', 'fails', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 6);
  assertEquals(envelope(stdout).result.errors, [
    { id: 'operation_timeout' },
    { id: 'cleanup_incomplete' },
  ]);
});

Deno.test(
  'a task container Docker finishes creating after the run was ended is still removed',
  async () => {
    const { project } = await fixture();

    // `seed` is ended in its dependsOn step `migrate`, `fails` in its own.
    for (const [task, runOutcome, errors, code] of [
      ['fails', { timedOut: true, exitCode: null }, [{ id: 'operation_timeout' }], 124],
      ['fails', { cancelled: true, exitCode: null }, [{ id: 'operation_cancelled' }], 130],
      ['seed', { timedOut: true, exitCode: null }, [{ id: 'operation_timeout' }], 124],
      ['seed', { cancelled: true, exitCode: null }, [{ id: 'operation_cancelled' }], 130],
    ] as const) {
      const stack = fakeStack({ runOutcome, containers: [web], lateContainerMs: 200 });

      const result = await runAce({
        args: ['run', task, '--json'],
        cwd: project,
        runner: stack.runner,
      });

      await stack.settled();

      assertEquals(result.code, code, result.stdout);
      assertEquals(envelope(result.stdout).result.errors, [...errors]);
      assertEquals(
        [...stack.containers.values()].filter(({ labels }) => labels?.['dev.ace.operation']),
        [],
        `${task} ${JSON.stringify(runOutcome)}`,
      );

      assert(stack.containers.has(web.name));
    }
  },
);

type CleanupReport = { cleanupComplete?: boolean; cleanupPending?: string[] };

const reportOf = (stdout: string) => (JSON.parse(stdout) as { report: CleanupReport }).report;

// The container name the run gave Compose with `--name`.
const runNames = (requests: ProcessRequest[]) =>
  requests
    .filter((request) => composeTail(request.argv)[0] === 'run')
    .map((request) => request.argv[request.argv.indexOf('--name') + 1]);

Deno.test(
  'a task container Docker creates 4 seconds after its run ended is still removed, and only then is cleanup complete',
  async () => {
    const { project } = await fixture();

    for (const [runOutcome, errors, code] of [
      [{ timedOut: true, exitCode: null }, [{ id: 'operation_timeout' }], 124],
      [{ cancelled: true, exitCode: null }, [{ id: 'operation_cancelled' }], 130],
    ] as const) {
      const stack = fakeStack({ runOutcome, containers: [web], lateContainerMs: 4000 });

      const result = await runAce({
        args: ['run', 'fails', '--json'],
        cwd: project,
        runner: stack.runner,
      });

      await stack.settled();

      const [name] = runNames(stack.requests);

      assertEquals(result.code, code, result.stdout);
      assertEquals(envelope(result.stdout).result.errors, [...errors]);
      assertEquals(reportOf(result.stdout).cleanupComplete, true);
      assertEquals([...stack.containers.keys()], [web.name], name);
    }
  },
);

Deno.test(
  'a run whose Compose client removed its own container leaves nothing, and Ace held its name',
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    const [name] = runNames(stack.requests);

    const claims = stack.requests.filter(
      ({ argv }) => argv[0] === 'create' && argv[argv.indexOf('--name') + 1] === name,
    );

    assertEquals(code, 130, stdout);
    assertEquals(reportOf(stdout).cleanupComplete, true);
    assertEquals(claims.length, 1);
    assertEquals([...stack.containers.keys()], [web.name]);
  },
);

Deno.test(
  'a task container Docker is still removing is waited for, and then cleanup is complete',
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      removingMs: 3000,
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await stack.settled();

    assertEquals(code, 130, stdout);
    assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(reportOf(stdout).cleanupComplete, true);
    assertEquals([...stack.containers.keys()], [web.name]);
  },
);

Deno.test(
  'a late task container that cannot be removed is cleanup_incomplete and named in the report',
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      lateContainerMs: 4000,
      failRemove: true,
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await stack.settled();

    const [name] = runNames(stack.requests);

    assertEquals(code, 6, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'operation_cancelled' },
      { id: 'cleanup_incomplete' },
    ]);

    assertEquals(reportOf(stdout).cleanupComplete, false);
    assertEquals(reportOf(stdout).cleanupPending, [name]);
  },
);

Deno.test(
  "another project's container with the run's exact name is left alone and the run is cleanup_incomplete",
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
      onRun: ({ name }, containers) =>
        containers.set(name, {
          name,
          project: 'ace-other',
          service: 'web',
          status: 'running',
          hostPorts: {},
        }),
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    const [name] = runNames(stack.requests);

    assertEquals(code, 6, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'operation_cancelled' },
      { id: 'cleanup_incomplete' },
    ]);

    assertEquals(reportOf(stdout).cleanupPending, [name]);
    assertEquals(stack.containers.get(name)?.project, 'ace-other');
  },
);

Deno.test(
  "the name is held with the service's own image, though other images are listed first",
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      lateContainerMs: 1000,
      images: ['sha256-other', serviceImage],
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await stack.settled();

    const [name] = runNames(stack.requests);

    const standIns = stack.requests
      .filter((request) => request.argv[0] === 'create')
      .map(({ argv }) => [argv[argv.indexOf('--name') + 1], ...argv.slice(-2)]);

    assertEquals(code, 130, stdout);
    assertEquals(reportOf(stdout).cleanupComplete, true);
    assert(standIns.length > 0);
    assertEquals(
      standIns,
      standIns.map(() => [name, serviceImage, 'true']),
    );

    assertEquals([...stack.containers.keys()], [web.name]);
  },
);

Deno.test(
  'a placeholder Docker refuses for another reason is cleanup_incomplete at once',
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
      failDocker: { verb: 'create', exitCode: 1, stderr: 'Error response from daemon: no space' },
    });

    const started = performance.now();

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 6, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'operation_cancelled' },
      { id: 'cleanup_incomplete' },
    ]);

    assert(performance.now() - started < 5000);
  },
);

Deno.test(
  'a service image the engine does not have is cleanup_incomplete, whatever other images it has',
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { timedOut: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
      images: ['sha256-other'],
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
      cleanupTimeoutMs: 500,
    });

    const [name] = runNames(stack.requests);

    const standIns = stack.requests.filter((request) => request.argv[0] === 'create');

    assertEquals(code, 6, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'operation_timeout' },
      { id: 'cleanup_incomplete' },
    ]);

    assertEquals(reportOf(stdout).cleanupComplete, false);
    assertEquals(reportOf(stdout).cleanupPending, [name]);
    // Tried again within the bound, never with an image that is not the service's.
    assert(standIns.length > 1);
    assert(standIns.every((request) => request.argv.at(-2) === serviceImage));
  },
);

Deno.test('a task that failed by itself still has its leftover container removed', async () => {
  const { project } = await fixture();
  const left = `${composeProject}-web-run-left`;

  // `--rm` did not get to remove the container of a run that failed.
  const stack = fakeStack({
    runOutcome: { exitCode: 7 },
    containers: [web],
    onRun: ({ operation }, containers) =>
      containers.set(left, {
        name: left,
        project: composeProject,
        service: 'web',
        status: 'exited',
        hostPorts: {},
        labels: { 'dev.ace.operation': operation },
      }),
  });

  const { code, stdout } = await runAce({
    args: ['run', 'fails', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 5, stdout);
  assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);
  assertEquals([...stack.containers.keys()], [web.name]);
});

Deno.test(
  "the sweep after an ended run leaves other runs', other projects' and unlabelled containers",
  async () => {
    const { project } = await fixture();

    const planted = (operation: string) => ({
      // A label that starts like this run's: a shard of it would carry it.
      [`${composeProject}-web-similar`]: { project: composeProject, operation: `${operation}-1` },
      // Another project's container that carries this run's label.
      'ace-other-web-run-1': { project: 'ace-other', operation },
      [`${composeProject}-web-other-run`]: {
        project: composeProject,
        operation: '00000000-0000-4000-8000-000000000000',
      },
      [`${composeProject}-web-unlabelled`]: { project: composeProject, operation: null },
    });

    const names = Object.keys(planted(''));

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      lateContainerMs: 200,
      onRun: ({ operation }, containers) => {
        for (const [name, entry] of Object.entries(planted(operation))) {
          containers.set(name, {
            name,
            project: entry.project,
            service: 'web',
            status: 'running',
            hostPorts: {},
            labels: entry.operation === null ? {} : { 'dev.ace.operation': entry.operation },
          });
        }
      },
    });

    const { code, stdout } = await runAce({
      args: ['run', 'seed', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await stack.settled();

    assertEquals(code, 130, stdout);
    assertEquals(stack.containers.has(`${composeProject}-web-run-1`), false);
    assertEquals(
      names.filter((name) => stack.containers.has(name)),
      names,
    );
  },
);

const removals = (requests: ProcessRequest[]) =>
  requests.filter(({ argv }) => argv[0] === 'rm').map(({ argv }) => argv);

// The labels each site checks before it removes a container, pinned as they are today.
Deno.test(
  'the sweep after a failed run removes what carries its project and operation, a stand-in too',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack({ runOutcome: { exitCode: 7 }, containers: [web] });
    const left = `${composeProject}-web-left`;
    const standIn = `${composeProject}-web-standin`;
    const otherRun = `${composeProject}-web-other-run`;
    const elsewhere = 'ace-other-web-run-1';
    let looks = 0;

    const plant = (name: string, owner: string, labels: Record<string, string>) =>
      stack.containers.set(name, {
        name,
        project: owner,
        service: 'web',
        status: 'created',
        hostPorts: {},
        labels,
      });

    const runner = {
      run(request: ProcessRequest) {
        const { argv } = request;
        const filter = argv[0] === 'ps' ? argv[argv.indexOf('--filter') + 1] : '';

        if (filter.startsWith('label=dev.ace.operation=')) {
          looks += 1;

          // The first look is the step's own cleanup; the second is the sweep.
          if (looks === 2) {
            const operation = filter.slice('label=dev.ace.operation='.length);

            plant(left, composeProject, { 'dev.ace.operation': operation });
            plant(standIn, composeProject, {
              'dev.ace.operation': operation,
              'dev.ace.standin': 'true',
            });

            plant(elsewhere, 'ace-other', { 'dev.ace.operation': operation });
            plant(otherRun, composeProject, {
              'dev.ace.operation': '00000000-0000-4000-8000-000000000000',
            });
          }
        }

        return stack.runner.run(request);
      },
    };

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(code, 5, stdout);
    assertEquals(looks, 2);
    assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);
    // The first is the name holder of the step.
    assertEquals(removals(stack.requests), [
      ['rm', '--force', 'standin-1'],
      ['rm', '--force', `cid-${left}`],
      ['rm', '--force', `cid-${standIn}`],
    ]);

    assertEquals([...stack.containers.keys()], [web.name, elsewhere, otherRun]);
    assertEquals(reportOf(stdout).cleanupComplete, true);
  },
);

Deno.test(
  "another run's container of the same project with the run's exact name is left alone and the run is cleanup_incomplete",
  async () => {
    const { project } = await fixture();
    const other = '00000000-0000-4000-8000-000000000000';

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
      onRun: ({ name }, containers) =>
        containers.set(name, {
          name,
          project: composeProject,
          service: 'web',
          status: 'running',
          hostPorts: {},
          labels: { 'dev.ace.operation': other },
        }),
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    const [name] = runNames(stack.requests);

    assertEquals(code, 6, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'operation_cancelled' },
      { id: 'cleanup_incomplete' },
    ]);

    assertEquals(reportOf(stdout).cleanupPending, [name]);
    assertEquals(removals(stack.requests), []);
    assertEquals(stack.containers.get(name)?.labels, { 'dev.ace.operation': other });
  },
);

Deno.test(
  "the run's own container under its name that Docker is removing is waited for by the claim, which sends no rm",
  async () => {
    const { project } = await fixture();
    let gone: Promise<void> = Promise.resolve();

    const stack = fakeStack({
      runOutcome: { cancelled: true, exitCode: null },
      containers: [web],
      runLeavesNothing: true,
      // With no create or destroy event, so the claim finds it and not the step's watch.
      onRun: ({ name, operation }, containers) => {
        Map.prototype.set.call(containers, name, {
          name,
          project: composeProject,
          service: 'web',
          status: 'removing',
          hostPorts: {},
          labels: { 'dev.ace.operation': operation },
        });

        gone = new Promise((done) => {
          setTimeout(() => {
            Map.prototype.delete.call(containers, name);
            done();
          }, 400);
        });
      },
    });

    const { code, stdout } = await runAce({
      args: ['run', 'fails', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await gone;

    const [name] = runNames(stack.requests);
    const claims = stack.requests.filter(({ argv }) => argv[0] === 'create');

    assertEquals(code, 130, stdout);
    assertEquals(reportOf(stdout).cleanupComplete, true);
    assert(claims.length > 1, `${claims.length} claims`);
    // The first is the step's own look by label, which Docker answers is already in progress;
    // the second is the name holder. The claim sent none while the container was going.
    assertEquals(removals(stack.requests), [
      ['rm', '--force', `cid-${name}`],
      ['rm', '--force', 'standin-1'],
    ]);

    assertEquals([...stack.containers.keys()], [web.name]);
  },
);

Deno.test('task commands read and write nothing outside the project', async () => {
  const { base, project } = await fixture();
  const before = await listTree(base);

  for (const args of [
    ['run', 'migrate'],
    ['run'],
    ['plan', 'task', 'migrate'],
    ['exec', 'web', '--', 'ls'],
  ]) {
    const { stateDirectory } = await runAce({
      args,
      cwd: project,
      runner: fakeStack({ containers: [web] }).runner,
    });

    assertEquals(await Deno.stat(stateDirectory).catch(() => null), null);
  }

  assertEquals(await listTree(base), before);
});

Deno.test('a task that still declares effect is rejected as an unknown manifest key', async () => {
  const { project } = await createProject('tasklist', [
    'tasks: { migrate: { service: web, argv: [migrate], effect: read-only } }',
  ]);

  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['run', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'manifest_invalid' }]);
});

Deno.test('--allow-destructive is no longer a task flag', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code } = await runAce({
    args: ['run', 'migrate', '--allow-destructive', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test('a cancelled interactive run exits 130 and removes only its own container', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ runOutcome: { cancelled: true }, containers: [web] });
  const { code } = await runAce({ args: ['run', 'console'], cwd: project, runner: stack.runner });

  assertEquals(code, 130);
  assertEquals([...stack.containers.keys()], [web.name]);

  // A witnessed ID needs no name holder.
  const [name] = runNames(stack.requests);
  assertEquals(
    stack.requests.filter((r) => r.argv[0] === 'rm').map((r) => r.argv),
    [['rm', '--force', `cid-${name}`]],
  );
});

Deno.test('an interactive run returns the exit status of its child as task_failed', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ runOutcome: { exitCode: 3 } });

  const { code, stdout } = await runAce({
    args: ['run', 'console'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 5);
  assertEquals(
    stdout,
    'task_failed: The task exited unsuccessfully. See the child exit code and output above.\n  Exited with code 3.\n',
  );

  assertEquals(lifecycle(stack.requests).filter((r) => composeTail(r.argv)[0] === 'run').length, 1);
});

Deno.test('a hostFiles task mounts the files given from outside the project', async () => {
  const { project } = await createProject('hostfiles', [
    'tasks: { import: { service: web, argv: [bin/import], forwardArgs: append, hostFiles: readOnly } }',
  ]);

  const downloads = await Deno.makeTempDir({ dir: testRoot });
  const outside = join(downloads, 'dog.csv');

  await Deno.writeTextFile(outside, 'dog\n');
  await Deno.writeTextFile(join(project, 'cat.csv'), 'cat\n');

  const stack = fakeStack();

  const ran = await runAce({
    args: ['run', 'import', '--', 'cat.csv', outside, '2324'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(ran.code, 0);

  const run = lifecycle(stack.requests).at(-1)?.argv ?? [];

  assertEquals(run.slice(run.indexOf('-v'), run.indexOf('-v') + 2), [
    '-v',
    `${outside}:${outside}:ro`,
  ]);

  assertEquals(run.filter((word) => word === '-v').length, 1);
  assertEquals(run.slice(-5), ['web', 'bin/import', 'cat.csv', outside, '2324']);

  const planned = await runAce({
    args: ['plan', 'task', 'import', '--json', '--', outside],
    cwd: project,
    runner: fakeStack().runner,
  });

  const plan = envelope(planned.stdout).result.data as Record<string, unknown>;

  assertEquals(plan.tasks, [
    {
      id: 'import',
      service: 'web',
      mode: 'run',
      interactive: false,
      argv: ['bin/import', outside],
      prerequisites: [],
      parallel: null,
      mounts: [{ path: outside, readOnly: true }],
    },
  ]);
});
