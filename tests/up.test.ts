import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import {
  composeText,
  createProject,
  envelope,
  fixtureProjectName,
  listTree,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const defaultProject = await fixtureProjectName('up');
const featureProject = await fixtureProjectName('up', 'feature');

function lifecycle(requests: ProcessRequest[]) {
  return requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');
}

Deno.test(
  'ace up in the default workspace starts the default services with derived values',
  async () => {
    const { base, project } = await createProject('up');
    const before = await listTree(base);
    const stack = fakeStack();

    const { code, stdout, stateDirectory } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);

    const parsed = envelope(stdout);

    assertEquals(parsed.operation, 'Workspaces.Up');
    assertEquals(parsed.projectId, 'shop');
    assertEquals(parsed.workspace, 'default');
    assertEquals(parsed.result.data, {
      created: false,
      workspaceName: 'default',
      projectId: 'shop',
      seeded: [],
      services: [
        { service: 'web', containerId: `cid-${defaultProject}-web-1`, state: 'unverified' },
        { service: 'store', containerId: `cid-${defaultProject}-store-1`, state: 'unverified' },
      ],
    });

    const [up] = lifecycle(stack.requests);

    assertEquals(up.argv, [
      'compose',
      '-f',
      join(project, 'compose.yaml'),
      '--project-directory',
      project,
      '--project-name',
      defaultProject,
      'up',
      '-d',
      'web',
      'store',
    ]);

    assertEquals(up.env.ACE_PORT_WEB, '38080');
    assertEquals(up.env.ACE_URL_WEB, 'http://127.0.0.1:38080/');
    assertEquals(up.env.ACE_INSTALLATION_ID, undefined);
    assertEquals(up.env.ACE_WORKSPACE_ID, undefined);

    // Nothing was written: no state directory, no overlay, no marker, no journal.
    assertEquals(await Deno.stat(stateDirectory).catch(() => null), null);
    assertEquals(await listTree(base), before);
    assertEquals(
      stack.requests.some(
        (r) => r.argv.includes('-f') && !r.argv.includes(join(project, 'compose.yaml')),
      ),
      false,
    );
  },
);

Deno.test('ace up with service operands starts exactly those roots', async () => {
  const { project } = await createProject('up');
  const stack = fakeStack();

  assertEquals(
    (await runAce({ args: ['up', 'store'], cwd: project, runner: stack.runner })).code,
    0,
  );

  assertEquals(composeTail(lifecycle(stack.requests)[0].argv), ['up', '-d', 'store']);
});

Deno.test('ace up of an unknown service is refused before anything starts', async () => {
  const { project } = await createProject('up');
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['up', 'ghost', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'service_unknown' }]);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test(
  'ace up refuses a same-name container that belongs to another compose project',
  async () => {
    const { project } = await createProject('up');

    const stack = fakeStack({
      objects: {
        [`container:${defaultProject}-web-1`]: { 'com.docker.compose.project': 'someone-else' },
      },
    });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 3);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'foreign_resource_conflict', kind: 'container', name: `${defaultProject}-web-1` },
    ]);

    assertEquals(lifecycle(stack.requests), []);
  },
);

Deno.test('ace up takes an object carrying the derived compose project as its own', async () => {
  const { project } = await createProject('up');

  const stack = fakeStack({
    objects: {
      [`volume:${defaultProject}_records`]: { 'com.docker.compose.project': defaultProject },
    },
  });

  assertEquals((await runAce({ args: ['up'], cwd: project, runner: stack.runner })).code, 0);
});

Deno.test('ace up reports a failing compose up and keeps its exit details', async () => {
  const { project } = await createProject('up');

  const stack = fakeStack({
    failCompose: { verb: 'up', exitCode: 1, stderr: 'port is already allocated' },
  });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(envelope(stdout).result.errors, [{ id: 'compose_failed' }]);
});

Deno.test('ace up -w feature creates the workspace folder and marker, then starts it', async () => {
  const { base, project } = await createProject('up');
  const stack = fakeStack();

  const { code, stdout, stateDirectory } = await runAce({
    args: ['up', '-w', 'feature', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);

  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals(envelope(stdout).result.data, {
    created: true,
    workspaceName: 'feature',
    projectId: 'shop',
    seeded: [],
    services: [
      { service: 'web', containerId: `cid-${featureProject}-web-1`, state: 'unverified' },
      { service: 'store', containerId: `cid-${featureProject}-store-1`, state: 'unverified' },
    ],
  });

  assertEquals(JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))), {
    schemaVersion: 1,
    project: 'shop',
    workspace: 'feature',
    primaryRoot: project,
  });

  assertEquals(await Deno.readTextFile(join(workspace, '.ace', '.gitignore')), '*\n');

  // A folder workspace carries the project's definition.
  assertEquals(await Deno.readTextFile(join(workspace, 'compose.yaml')), composeText);
  assertEquals(
    await Deno.readTextFile(join(workspace, 'ace.yaml')),
    manifestText(['workspaces: { mode: directory }']),
  );

  const [up] = lifecycle(stack.requests);

  assertEquals(up.argv.slice(0, 7), [
    'compose',
    '-f',
    join(workspace, 'compose.yaml'),
    '--project-directory',
    workspace,
    '--project-name',
    featureProject,
  ]);

  assertEquals(up.cwd, workspace);
  assertEquals(up.env.ACE_WORKSPACE, 'feature');
  assertEquals(up.env.ACE_WORKSPACE_ROOT, workspace);
  assertEquals(await Deno.stat(stateDirectory).catch(() => null), null);
});

Deno.test(
  'a second ace up -w feature starts the workspace without recreating anything',
  async () => {
    const { base, project } = await createProject('up');

    assertEquals(
      (await runAce({ args: ['up', '-w', 'feature'], cwd: project, runner: fakeStack().runner }))
        .code,
      0,
    );

    const before = await listTree(base);

    const marker = await Deno.readTextFile(
      join(base, 'shop-workspaces', 'feature', '.ace', 'workspace.json'),
    );

    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['up', '-w', 'feature', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0);
    assertEquals((envelope(stdout).result.data as { created: boolean }).created, false);
    assertEquals(await listTree(base), before);
    assertEquals(
      await Deno.readTextFile(join(base, 'shop-workspaces', 'feature', '.ace', 'workspace.json')),
      marker,
    );

    assertEquals(lifecycle(stack.requests).length, 1);
  },
);

Deno.test(
  'plain ace up inside a named workspace starts that workspace; -w default goes back',
  async () => {
    const { base, project } = await createProject('up');
    await runAce({ args: ['up', '-w', 'feature'], cwd: project, runner: fakeStack().runner });

    const workspace = join(base, 'shop-workspaces', 'feature');
    await Deno.mkdir(join(workspace, 'src'));

    const inside = await runAce({
      args: ['up', '--json'],
      cwd: join(workspace, 'src'),
      runner: fakeStack().runner,
    });

    assertEquals(envelope(inside.stdout).workspace, 'feature');

    const back = await runAce({
      args: ['up', '-w', 'default', '--json'],
      cwd: join(workspace, 'src'),
      runner: fakeStack().runner,
    });

    assertEquals(envelope(back.stdout).workspace, 'default');
    assertEquals((envelope(back.stdout).result.data as { created: boolean }).created, false);
  },
);

Deno.test('ace up -w with an invalid name creates nothing', async () => {
  const { base, project } = await createProject('up');
  const before = await listTree(base);
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['up', '-w', 'Bad Name', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'workspace_name_invalid' }]);
  assertEquals(await listTree(base), before);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test(
  'creation options are rejected on an existing workspace and with the default one',
  async () => {
    const { project } = await createProject('up');
    await runAce({ args: ['up', '-w', 'feature'], cwd: project, runner: fakeStack().runner });

    for (const args of [
      ['up', '-w', 'feature', '--branch', 'app:x'],
      ['up', '--branch', 'app:x'],
      ['up', '-w', 'other', '--root', '/tmp/elsewhere'],
      ['up', '-w', 'other', '--profile', 'debug'],
    ]) {
      const stack = fakeStack();

      const { code } = await runAce({
        args: [...args, '--json'],
        cwd: project,
        runner: stack.runner,
      });

      assertEquals(code, 2, args.join(' '));
      assertEquals(lifecycle(stack.requests), []);
    }
  },
);

Deno.test('ace up outside a project needs a project', async () => {
  const { base } = await createProject('up');

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: base,
    runner: fakeStack().runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'project_required' }]);
});

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await new Deno.Command('git', {
    args,
    cwd,
    stdout: 'null',
    stderr: 'piped',
  }).output();

  assert(result.success, new TextDecoder().decode(result.stderr));
}

Deno.test('ace up -w with a repository adds a Git worktree on the prefixed branch', async () => {
  const { base, project } = await createProject('upgit', [
    'repositories: { app: { path: ., baseRef: main, environmentFiles: [{ source: .env.example, destination: .env }] } }',
    'services: { web: { repositories: [app] }, store: { repositories: [app] } }',
  ]);

  await Deno.writeTextFile(join(project, '.env.example'), 'A=1\n');
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  const stack = fakeStack();
  const real = withRealGit(stack.runner);
  const gitRequests: ProcessRequest[] = [];

  const runner = {
    run: (request: ProcessRequest) => {
      if (request.executable === 'git') {
        gitRequests.push(request);
      }

      return real.run(request);
    },
  };

  const first = await runAce({ args: ['up', '-w', 'feature', '--json'], cwd: project, runner });

  assertEquals(first.code, 0, first.stdout);

  const workspace = join(base, 'shop-workspaces', 'feature');

  assertEquals(await Deno.readTextFile(join(workspace, 'compose.yaml')), composeText);
  assertEquals(await Deno.readTextFile(join(workspace, '.env')), 'A=1\n');

  const branches = await new Deno.Command('git', {
    args: ['-C', project, 'branch', '--list', 'ace/feature'],
    stdout: 'piped',
  }).output();

  assertEquals(new TextDecoder().decode(branches.stdout).trim(), '+ ace/feature');

  // A worktree workspace needs no marker: Git says what it is.
  const marker = join(workspace, '.ace', 'workspace.json');

  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
  gitRequests.length = 0;

  const second = await runAce({ args: ['up', '-w', 'feature', '--json'], cwd: project, runner });

  // The first `up` left the stack running, so the second one finds it up and changes nothing.
  assertEquals(second.code, 0);
  assertEquals(envelope(second.stdout).result.data, {
    alreadyRunning: true,
    workspace: 'feature',
    services: ['web', 'store'],
  });

  await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
  assertEquals(gitRequests.length, 0);
});

Deno.test('ace up -w feature --branch repo:name uses that branch for the repository', async () => {
  const { project } = await createProject('upbranch', [
    'repositories: { app: { path: ., baseRef: main } }',
    'services: { web: { repositories: [app] }, store: { repositories: [app] } }',
  ]);

  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  const runner = withRealGit(fakeStack().runner);

  const run = await runAce({
    args: ['up', '-w', 'feature', '--branch', 'app:custom'],
    cwd: project,
    runner,
  });

  assertEquals(run.code, 0, run.stdout);

  const branches = await new Deno.Command('git', {
    args: ['-C', project, 'branch', '--list', 'custom', 'ace/feature'],
    stdout: 'piped',
  }).output();

  assertEquals(new TextDecoder().decode(branches.stdout).trim(), '+ custom');
});

Deno.test('ace up --branch for an undeclared repository creates nothing', async () => {
  const { base, project } = await createProject('upbranch');
  const before = await listTree(base);

  const { code, stdout } = await runAce({
    args: ['up', '-w', 'feature', '--branch', 'ghost:x', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'repository_unknown' }]);
  assertEquals(await listTree(base), before);
});

const startupTasks = [
  'tasks: { migrate: { service: web, requires: [store], argv: [migrate] }, seed: { service: web, argv: [seed] } }',
  'startup: { tasks: [migrate, seed] }',
];

const startupProject = await fixtureProjectName('taskup');

Deno.test('ace up runs the startup tasks in order after the stack is up, every time', async () => {
  const { project } = await createProject('taskup', startupTasks);

  for (let round = 0; round < 2; round += 1) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);

    assertEquals(
      lifecycle(stack.requests).map((r) =>
        composeTail(r.argv).filter(
          (entry, index, all) =>
            !entry.startsWith('dev.ace.operation=') &&
            !entry.startsWith('dev.ace.owner=') &&
            !entry.startsWith('dev.ace.task=') &&
            !(entry === '--label' && all[index + 1]?.startsWith('dev.ace.task=')) &&
            !(entry === '--label' && all[index + 1]?.startsWith('dev.ace.owner=')) &&
            all[index - 1] !== '--name',
        ),
      ),
      [
        ['up', '-d', 'web', 'store'],
        ['up', '-d', '--wait', 'store'],
        ['run', '--rm', '--no-deps', '-T', '--label', '--name', 'web', 'migrate'],
        ['run', '--rm', '--no-deps', '-T', '--label', '--name', 'web', 'seed'],
      ],
    );

    assertEquals(lifecycle(stack.requests)[0].argv.includes(startupProject), true);
  }
});

// One `ace up` runs every startup task through the same Tasks.Run, which numbers the containers
// of all its steps one after the other.
Deno.test(
  'the startup tasks of one ace up number their containers one after the other',
  async () => {
    const { project } = await createProject('taskup', startupTasks);
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    const runs = lifecycle(stack.requests)
      .map((request) => composeTail(request.argv))
      .filter(([verb]) => verb === 'run');

    const names = runs.map((tail) => tail[tail.indexOf('--name') + 1]);

    const operations = runs.map((tail) =>
      tail
        .find((entry) => entry.startsWith('dev.ace.operation='))!
        .slice('dev.ace.operation='.length),
    );

    assertEquals(code, 0, stdout);
    assertEquals(runs.length, 2);
    // Each task's run has a label of its own: the invocation, then the run's place in the `up`.
    const invocation = operations[0].slice(0, -'-1'.length);
    assertEquals(operations, [`${invocation}-1`, `${invocation}-2`]);
    assertEquals(names, [
      `${startupProject}-web-${operations[0]}-1`,
      `${startupProject}-web-${operations[1]}-2`,
    ]);
  },
);

// A container the first task left behind carries that task's label: the second task's look for its
// own containers, and the sweep after it failed, leave it alone.
Deno.test(
  "a failing startup task removes only its own containers, not one an earlier task's run left",
  async () => {
    const { project } = await createProject('taskup', startupTasks);
    const left = `${startupProject}-web-left`;
    const operations: string[] = [];

    const stack = fakeStack({
      onRun: ({ operation }, containers) => {
        operations.push(operation);

        if (operations.length === 2) {
          containers.set(left, {
            name: left,
            project: startupProject,
            service: 'web',
            status: 'exited',
            hostPorts: {},
            labels: { 'dev.ace.operation': operations[0], 'dev.ace.task': 'migrate' },
          });
        }
      },
    });

    const runner = {
      run: async (request: ProcessRequest) => {
        const result = await stack.runner.run(request);
        const tail = request.argv[0] === 'compose' ? composeTail(request.argv) : [];

        return tail[0] === 'run' && tail.at(-1) === 'seed' ? { ...result, exitCode: 7 } : result;
      },
    };

    const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

    assertEquals(code, 5, stdout);
    assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);
    assertEquals(
      stack.requests.filter(({ argv }) => argv[0] === 'rm').map(({ argv }) => argv),
      [
        ['rm', '--force', 'standin-1'],
        ['rm', '--force', 'standin-2'],
      ],
    );

    assertEquals(stack.containers.get(left)?.labels?.['dev.ace.task'], 'migrate');
  },
);

Deno.test(
  'the first failing startup task stops the rest and fails ace up with its error',
  async () => {
    const { project } = await createProject('taskup', startupTasks);
    const stack = fakeStack({ runOutcome: { exitCode: 7 } });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 5);
    assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);
    assertEquals(
      lifecycle(stack.requests).filter((r) => composeTail(r.argv)[0] === 'run').length,
      1,
    );
  },
);

Deno.test(
  'a startup task container Docker finishes creating after the task was ended is still removed',
  async () => {
    const { project } = await createProject('taskup', startupTasks);

    const stack = fakeStack({
      runOutcome: { timedOut: true, exitCode: null },
      lateContainerMs: 200,
    });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    await stack.settled();

    assertEquals(code, 124, stdout);
    assertEquals(envelope(stdout).result.errors, [{ id: 'operation_timeout' }]);
    assertEquals(
      [...stack.containers.values()].filter(({ labels }) => labels?.['dev.ace.operation']),
      [],
    );
  },
);

Deno.test('a failing compose up never reaches the startup tasks', async () => {
  const { project } = await createProject('taskup', startupTasks);
  const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr: 'boom' } });
  const { code } = await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  assertEquals(code, 4);
  assertEquals(
    lifecycle(stack.requests).filter((r) => composeTail(r.argv)[0] === 'run'),
    [],
  );
});

async function sourceRepository(base: string): Promise<string> {
  const remote = join(base, 'remote-app');

  await Deno.mkdir(remote, { recursive: true });
  await Deno.writeTextFile(join(remote, '.env.example'), 'KEY=example\n');
  await git(remote, 'init', '-q', '-b', 'main');
  await git(remote, 'add', '.');
  await git(remote, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');

  return remote;
}

function setupManifest(remote: string): string[] {
  return [
    `repositories: { app: { path: app, remote: "${remote}", baseRef: main, environmentFiles: [{ source: .env.example, destination: .env }] } }`,
    'services: { web: { repositories: [app] }, store: {} }',
  ];
}

function recording(fake: ReturnType<typeof fakeStack>) {
  const order: string[] = [];
  const real = withRealGit(fake.runner);

  return {
    order,
    runner: {
      run: (request: ProcessRequest) => {
        order.push(
          request.executable === 'git'
            ? `git ${request.argv.join(' ')}`
            : (composeTail(request.argv)[0] ?? request.argv[0]),
        );

        return real.run(request);
      },
    },
  };
}

Deno.test(
  'ace up clones a missing repository and copies its env file before starting',
  async () => {
    const { base, project } = await createProject('setupup');
    const remote = await sourceRepository(base);

    await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText(setupManifest(remote)));

    const run = recording(fakeStack());

    const { code, stdout, stateDirectory } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: run.runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(await Deno.readTextFile(join(project, 'app', '.env')), 'KEY=example\n');
    assertEquals(await Deno.stat(stateDirectory).catch(() => null), null);

    const firstClone = run.order.findIndex((entry) => entry.startsWith('git clone'));
    const firstCompose = run.order.indexOf('config');

    assertEquals(firstClone >= 0 && firstClone < firstCompose, true, run.order.join(' | '));
  },
);

Deno.test('a second ace up clones nothing and leaves an existing env file alone', async () => {
  const { base, project } = await createProject('setupup');
  const remote = await sourceRepository(base);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText(setupManifest(remote)));
  await runAce({ args: ['up'], cwd: project, runner: recording(fakeStack()).runner });
  await Deno.writeTextFile(join(project, 'app', '.env'), 'KEY=mine\n');

  const run = recording(fakeStack());

  assertEquals((await runAce({ args: ['up'], cwd: project, runner: run.runner })).code, 0);
  assertEquals(
    run.order.filter((entry) => entry.startsWith('git')),
    [],
  );

  assertEquals(await Deno.readTextFile(join(project, 'app', '.env')), 'KEY=mine\n');
});

Deno.test('ace plan up and ace up set up from the directory without a registry', async () => {
  const { base, project } = await createProject('setupup');
  const remote = await sourceRepository(base);

  await Deno.writeTextFile(join(project, 'ace.yaml'), manifestText(setupManifest(remote)));

  const planned = await runAce({
    args: ['plan', 'up', '--json'],
    cwd: project,
    runner: withRealGit(fakeStack().runner),
  });

  assertEquals(planned.code, 0, planned.stdout);
  assertEquals((envelope(planned.stdout).result.data as { setup: unknown }).setup, {
    repositories: ['app'],
    environmentFiles: [join(project, 'app', '.env')],
  });

  const done = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: withRealGit(fakeStack().runner),
  });

  assertEquals(done.code, 0, done.stdout);
  assertEquals(JSON.parse(done.stdout).report.setup.cloned, ['app']);
  assertEquals(await Deno.readTextFile(join(project, 'app', '.env')), 'KEY=example\n');
  assertEquals(await Deno.stat(done.stateDirectory).catch(() => null), null);
});

Deno.test('ace up runs an interactive startup task attached to the terminal', async () => {
  const { project } = await createProject('taskup', [
    'tasks: { shell: { service: web, interactive: true, argv: [sh] } }',
    'startup: { tasks: [shell] }',
  ]);

  const stack = fakeStack();
  const { code } = await runAce({ args: ['up'], cwd: project, runner: stack.runner });

  assertEquals(code, 0);

  const run = lifecycle(stack.requests).at(-1) as ProcessRequest;

  assertEquals(composeTail(run.argv).slice(0, 3), ['run', '--rm', '--no-deps']);
  assertEquals(run.argv.includes('-T'), false);
  assertEquals([run.stdin, run.output, run.timeoutMs], ['inherit', 'inherit', null]);
  assertEquals(run.argv.slice(-2), ['web', 'sh']);
});

Deno.test('a stopped workspace gives up a port another workspace has taken since', async () => {
  const { project } = await createProject('ports');
  const stack = fakeStack();

  const portOf = () =>
    stack.requests.filter((r) => composeTail(r.argv)[0] === 'up').at(-1)?.env.ACE_PORT_WEB;

  assertEquals((await runAce({ args: ['up'], cwd: project, runner: stack.runner })).code, 0);
  assertEquals(portOf(), '38080');

  // The default stack stops; its container still remembers 38080, and `feature` takes it.
  for (const container of stack.containers.values()) {
    container.status = 'exited';
  }

  assertEquals(
    (
      await runAce({
        args: ['up', '-w', 'feature'],
        cwd: project,
        runner: withRealGit(stack.runner),
      })
    ).code,
    0,
  );

  assertEquals(portOf(), '38080');

  // Starting default again: Docker would refuse 38080 now, and Ace's probe sees it held.
  const again = await runAce({ args: ['up'], cwd: project, runner: stack.runner, busy: [38080] });

  assertEquals(again.code, 0);
  assertEquals(portOf(), '38081');
});

const reportOf = (stdout: string) =>
  (JSON.parse(stdout) as { report: Record<string, unknown> }).report;

const notes = ['childExitCode', 'setup', 'builds', 'readinessUnverified', 'startupTasks'];

Deno.test(
  'ace up --json without startup tasks keeps its notes in the report, in order',
  async () => {
    const { project } = await createProject('up');

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 0, stdout);

    const report = reportOf(stdout);
    const data = envelope(stdout).result.data as Record<string, unknown>;

    assertEquals(Object.keys(report), ['setup', 'readinessUnverified', 'startupTasks']);
    assertEquals(report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(report.readinessUnverified, true);
    assertEquals(report.startupTasks, []);

    for (const key of notes) {
      assertEquals(key in data, false, key);
    }

    assertEquals(Object.keys(data), [
      'created',
      'workspaceName',
      'projectId',
      'services',
      'seeded',
    ]);
  },
);

Deno.test(
  'ace up --json swallows a Compose refusal of the up-check, with its exit code first',
  async () => {
    const { project } = await createProject('up');

    const stack = fakeStack({
      containers: [
        {
          name: `${defaultProject}-web-1`,
          project: defaultProject,
          service: 'web',
          status: 'exited',
          hostPorts: {},
        },
      ],
      failCompose: { verb: 'config', exitCode: 9, stderr: 'yaml: bad indent', times: 1 },
    });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);

    const report = reportOf(stdout);

    assertEquals(Object.keys(report), [
      'childExitCode',
      'setup',
      'readinessUnverified',
      'startupTasks',
    ]);

    assertEquals(report.childExitCode, 9);
    assertEquals(
      Object.keys(envelope(stdout).result.data as Record<string, unknown>).some((key) =>
        notes.includes(key),
      ),
      false,
    );
  },
);

// The stack's own `builds` and the builds of a startup task's run are two keys of the report: the
// task's used to overwrite the stack's.
Deno.test('ace up --json keeps the stack builds beside the builds of a startup task', async () => {
  const { project } = await createProject('taskbuild', [
    'tasks: { migrate: { service: web, argv: [migrate] } }',
    'startup: { tasks: [migrate] }',
  ]);

  const stack = fakeStack({ remoteBuilds: ['web', 'store'] });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);

  const report = reportOf(stdout);

  const outcomes = (key: string) =>
    (report[key] as { service: string; outcome: string }[]).map(({ service, outcome }) => [
      service,
      outcome,
    ]);

  assertEquals(outcomes('builds'), [
    ['web', 'unshared'],
    ['store', 'unshared'],
  ]);

  assertEquals(outcomes('taskBuilds'), [['web', 'unshared']]);
});
