import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { Rejection } from '@/core/operation.ts';
import { resolveOpener } from '@/stacks/operations/open.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  listTree,
  runAce,
} from './helpers/derivedProject.ts';

const composeProject = await fixtureProjectName('stack');

function lifecycle(requests: ProcessRequest[]) {
  return requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');
}

async function fixture() {
  return createProject('stack');
}

Deno.test('compose runs with the derived project name, files and environment', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code } = await runAce({
    args: ['restart', 'web'],
    cwd: join(project),
    runner: stack.runner,
  });

  assertEquals(code, 0);

  const [config, restart] = stack.requests.filter((r) => r.argv[0] === 'compose');

  assertEquals(config.argv, [
    'compose',
    '-f',
    join(project, 'compose.yaml'),
    '--project-directory',
    project,
    '--project-name',
    composeProject,
    'config',
    '--format',
    'json',
  ]);

  assertEquals(restart.argv.slice(-2), ['restart', 'web']);
  assertEquals(restart.cwd, project);

  const ace = Object.fromEntries(
    Object.entries(restart.env).filter(([key]) => key.startsWith('ACE_')),
  );

  assertEquals(ace, {
    ACE_PROJECT_ID: 'shop',
    ACE_WORKSPACE: 'default',
    ACE_NAMESPACE: composeProject,
    ACE_WORKSPACE_ROOT: project,
    ACE_PORT_WEB: '38080',
    ACE_URL_WEB: 'http://127.0.0.1:38080/',
  });
});

Deno.test('status lists only containers of the derived compose project', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: { '80/tcp': '24567' },
      },
      {
        name: 'other-web-1',
        project: 'ace-shop-feature-11111111',
        service: 'worker',
        status: 'running',
        hostPorts: {},
      },
    ],
  });

  const { code, stdout } = await runAce({
    args: ['status', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);

  const parsed = envelope(stdout);

  assertEquals(parsed.operation, 'Stacks.Status');
  assertEquals(parsed.projectId, 'shop');
  assertEquals(parsed.workspace, 'default');

  assertEquals(parsed.result.data, {
    variant: { name: null, set: {} },
    services: [
      { service: 'web', containerId: `cid-${composeProject}-web-1`, state: 'running', exitCode: 0 },
      { service: 'store', containerId: null, state: 'absent', exitCode: null },
    ],
    endpoints: [
      {
        key: 'web',
        service: 'web',
        portKey: 'web',
        target: 80,
        hostPort: 24567,
        host: '127.0.0.1',
        scheme: 'http',
        path: '/',
        url: 'http://127.0.0.1:24567/',
        hasDomain: false,
        wildcard: false,
        tls: false,
        proxy: false,
        domain: null,
      },
    ],
  });

  // Reading the project's own containers is the only Docker call there is.
  assertEquals(
    stack.requests.map((r) => r.argv.slice(0, 2).join(' ')),
    ['ps --all', 'container inspect', 'ps --all', 'container inspect'],
  );
});

Deno.test('a published port of a running stack is reused, not probed again', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: { '80/tcp': '24567' },
      },
    ],
  });

  const { stdout } = await runAce({
    args: ['open', '--print', '--json'],
    cwd: project,
    runner: stack.runner,
    busy: [38080],
  });

  assertEquals(envelope(stdout).result.data, { endpoint: 'web', url: 'http://127.0.0.1:24567/' });
});

Deno.test('open --print prints the URL of the resolved port and launches nothing', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['open', '--print'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(stdout, 'http://127.0.0.1:38080/\n');
  assertEquals(
    stack.requests.filter((r) => r.executable !== 'docker'),
    [],
  );
});

Deno.test('open skips a busy preferred port and uses the next free one', async () => {
  const { project } = await fixture();

  const { stdout } = await runAce({
    args: ['open', '--print'],
    cwd: project,
    runner: fakeStack().runner,
    busy: [38080, 38081],
  });

  assertEquals(stdout, 'http://127.0.0.1:38082/\n');
});

Deno.test('open without --print hands the URL to the platform opener', async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const { code } = await runAce({ args: ['open'], cwd: project, runner: stack.runner });

  assertEquals(code, 0);

  const opener = resolveOpener();
  assert(opener);

  const launched = stack.requests.filter((r) => r.executable === opener.executable);

  assertEquals(launched.length, 1);
  assertEquals(launched[0].argv, ['http://127.0.0.1:38080/']);
});

Deno.test('open of an undeclared endpoint is invalid input and launches nothing', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['open', 'nope', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'endpoint_unknown' }]);
  assertEquals(
    stack.requests.filter((r) => r.executable !== 'docker'),
    [],
  );
});

Deno.test('stop stops the named services only, with the exact argv', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['stop', 'web', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, { services: ['web'] });

  const [stop] = lifecycle(stack.requests);

  assertEquals(stop.argv.slice(-2), ['stop', 'web']);
  assertEquals(lifecycle(stack.requests).length, 1);
});

Deno.test('stop without services stops everything the model declares', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { stdout } = await runAce({
    args: ['stop', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(envelope(stdout).result.data, { services: ['web', 'store'] });
  assertEquals(composeTail(lifecycle(stack.requests)[0].argv), ['stop']);
});

Deno.test('stop of an unknown service stops nothing', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['stop', 'ghost', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'service_unknown' }]);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test('down removes only the derived project and never passes a volume flag', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: {},
      },
      {
        name: 'ace-shop-feature-11111111-web-1',
        project: 'ace-shop-feature-11111111',
        service: 'web',
        status: 'running',
        hostPorts: {},
      },
    ],
    objects: {
      [`volume:${composeProject}_records`]: { 'com.docker.compose.project': composeProject },
    },
  });

  const { code, stdout } = await runAce({
    args: ['down', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(envelope(stdout).result.data, {
    preservedVolumes: [`${composeProject}_records`],
    missingVolumes: [],
    deletedVolumes: [],
  });

  const [down] = lifecycle(stack.requests);

  assertEquals(composeTail(down.argv), ['down', '--remove-orphans']);
  assertEquals([...stack.containers.keys()], ['ace-shop-feature-11111111-web-1']);
});

// As `docker compose down --volumes`: the stack's own volumes go, external ones stay.
Deno.test('down --volumes deletes the volumes of this stack only and says which', async () => {
  const { project } = await fixture();

  for (const flag of ['--volumes', '-v']) {
    const stack = fakeStack({
      objects: {
        [`volume:${composeProject}_records`]: { 'com.docker.compose.project': composeProject },
        'volume:ace-shop-feature-11111111_records': {
          'com.docker.compose.project': 'ace-shop-feature-11111111',
        },
      },
    });

    const { code, stdout } = await runAce({
      args: ['down', flag, '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);

    assertEquals(envelope(stdout).result.data, {
      preservedVolumes: [],
      missingVolumes: [],
      deletedVolumes: [`${composeProject}_records`],
    });

    const [down] = lifecycle(stack.requests);

    assertEquals(composeTail(down.argv), ['down', '--remove-orphans', '--volumes']);
    assertEquals(Object.keys(stack.objects), ['volume:ace-shop-feature-11111111_records']);
  }

  const human = await runAce({
    args: ['down', '--volumes'],
    cwd: project,
    runner: fakeStack({
      objects: {
        [`volume:${composeProject}_records`]: { 'com.docker.compose.project': composeProject },
      },
    }).runner,
  });

  assertEquals(human.stdout.includes(`Deleted volumes: ${composeProject}_records`), true);

  const elsewhere = await runAce({
    args: ['stop', '--volumes', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(elsewhere.stdout).result.errors, [{ id: 'arguments_invalid' }]);
});

Deno.test('down reports a missing persistent volume without recreating it', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { stdout } = await runAce({
    args: ['down', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(envelope(stdout).result.data, {
    preservedVolumes: [],
    missingVolumes: [`${composeProject}_records`],
    deletedVolumes: [],
  });

  assertEquals(
    stack.requests.filter((r) => r.argv.includes('create')),
    [],
  );
});

Deno.test('logs is finite by default and rejects an unknown service', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code } = await runAce({
    args: ['logs', 'web'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(composeTail(lifecycle(stack.requests)[0].argv), ['logs', '--tail', '200', 'web']);

  const unknown = await runAce({
    args: ['logs', 'ghost', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(unknown.code, 2);
  assertEquals(envelope(unknown.stdout).result.errors, [{ id: 'service_unknown' }]);
});

Deno.test('restart is one compose restart and refuses an undeclared service', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  assertEquals((await runAce({ args: ['restart'], cwd: project, runner: stack.runner })).code, 0);
  assertEquals(
    lifecycle(stack.requests).map((r) => composeTail(r.argv)),
    [['restart']],
  );

  const refused = fakeStack();

  const result = await runAce({
    args: ['restart', 'ghost', '--json'],
    cwd: project,
    runner: refused.runner,
  });

  assertEquals(result.code, 2);
  assertEquals(envelope(result.stdout).result.errors, [{ id: 'service_unknown' }]);
  assertEquals(lifecycle(refused.requests), []);
});

Deno.test(
  'start runs attached compose up without a deadline and passes the exit code on',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack();

    assertEquals(
      (await runAce({ args: ['start', 'web'], cwd: project, runner: stack.runner })).code,
      0,
    );

    const [up] = lifecycle(stack.requests);

    assertEquals(composeTail(up.argv), ['up', 'web']);
    assertEquals([up.output, up.stdin, up.timeoutMs], ['stream', 'inherit', null]);

    const failing = fakeStack({ failCompose: { verb: 'up', exitCode: 3, stderr: 'boom' } });

    const result = await runAce({
      args: ['start', '--json'],
      cwd: project,
      runner: failing.runner,
    });

    assertEquals(result.code, 4);
    assertEquals(envelope(result.stdout).result.errors, [{ id: 'compose_failed' }]);
  },
);

Deno.test('a model that publishes another host port than the resolved one is refused', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ publishedPort: '9999' });

  const { code, stdout } = await runAce({
    args: ['restart', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'port_binding_invalid' }]);
  assertEquals(lifecycle(stack.requests), []);
});

Deno.test('stack commands read and write nothing outside the project', async () => {
  const { base, project } = await fixture();
  const before = await listTree(base);

  for (const args of [['status'], ['stop'], ['down'], ['restart'], ['open', '--print']]) {
    const { stateDirectory } = await runAce({ args, cwd: project, runner: fakeStack().runner });

    assertEquals(await Deno.stat(stateDirectory).catch(() => null), null);
  }

  assertEquals(await listTree(base), before);
});

Deno.test(
  'the removed ace stack forms, an unknown command or extra operands are invalid input',
  async () => {
    const { project } = await fixture();

    for (const args of [
      ['stack', 'status'],
      ['stack', 'up'],
      ['stack', 'frob'],
      ['frob'],
      ['down', 'web'],
      ['status', 'web'],
      ['open', 'web', 'extra'],
    ]) {
      const { code } = await runAce({
        args: [...args, '--json'],
        cwd: project,
        runner: fakeStack().runner,
      });

      assertEquals(code, 2, args.join(' '));
    }

    assertEquals(outcome().exitCode, 0);
  },
);

Deno.test('resolveOpener returns an absolute opener per OS', () => {
  const empty = () => undefined;

  assertEquals(resolveOpener('darwin', empty), { executable: '/usr/bin/open', env: {} });
  assertEquals(resolveOpener('linux', empty), { executable: '/usr/bin/xdg-open', env: {} });
  assertEquals(resolveOpener('windows', empty), null);
});

Deno.test('the Linux opener forwards only present desktop-session variables', () => {
  const parent: Record<string, string> = {
    DISPLAY: ':0',
    WAYLAND_DISPLAY: 'wayland-0',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    XDG_RUNTIME_DIR: '/run/user/1000',
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    ACE_SECRET: 'never-forwarded',
  };

  assertEquals(
    resolveOpener('linux', (key) => parent[key]),
    {
      executable: '/usr/bin/xdg-open',
      env: {
        DISPLAY: ':0',
        WAYLAND_DISPLAY: 'wayland-0',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDG_RUNTIME_DIR: '/run/user/1000',
        PATH: '/usr/bin:/bin',
      },
    },
  );

  assertEquals(
    resolveOpener('linux', (key) => (key === 'DISPLAY' ? ':1' : undefined)),
    { executable: '/usr/bin/xdg-open', env: { DISPLAY: ':1' } },
  );

  assertEquals(
    resolveOpener('darwin', (key) => parent[key]),
    { executable: '/usr/bin/open', env: {} },
  );
});

Deno.test('a nonzero opener exit is opener_failed with the opener output', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const runner = {
    run: (request: ProcessRequest) =>
      request.executable === 'docker'
        ? stack.runner.run(request)
        : Promise.resolve(outcome({ exitCode: 1, stderr: 'no display' })),
  };

  const { code, stdout } = await runAce({ args: ['open', '--json'], cwd: project, runner });
  const parsed = envelope(stdout);

  assertEquals(code, 3);
  assertEquals(parsed.result.errors, [{ id: 'opener_failed' }]);
});

Deno.test('an opener that cannot be started keeps the runner error', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const runner = {
    run: (request: ProcessRequest) =>
      request.executable === 'docker'
        ? stack.runner.run(request)
        : Promise.reject(new Rejection(['process_unavailable'])),
  };

  const { code, stdout } = await runAce({ args: ['open', '--json'], cwd: project, runner });

  assertEquals(code, 4);
  assertEquals(envelope(stdout).result.errors, [{ id: 'process_unavailable' }]);
});

Deno.test('stack commands outside any project are refused before any process runs', async () => {
  const { base } = await fixture();

  for (const args of [
    ['up'],
    ['up', '-w', 'feature'],
    ['status'],
    ['stop'],
    ['down'],
    ['logs'],
    ['restart'],
    ['start'],
    ['open'],
  ]) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: base,
      runner: stack.runner,
    });

    assertEquals(code, 2, args.join(' '));
    assertEquals(envelope(stdout).result.errors, [{ id: 'project_required' }], args.join(' '));
    assertEquals(stack.requests, [], args.join(' '));
  }
});

Deno.test('lifecycle flags outside their commands are invalid input', async () => {
  const { project } = await fixture();

  for (const args of [
    ['status', '--print'],
    ['down', '--follow'],
    ['logs', '--tail', 'ten'],
    ['up', '--root', '/tmp/elsewhere'],
  ]) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 2, args.join(' '));
    assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }], args.join(' '));
    assertEquals(stack.requests, [], args.join(' '));
  }
});

Deno.test('a compose cancellation while starting is operation_cancelled', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const runner = {
    run: (request: ProcessRequest) =>
      request.argv.includes('up')
        ? Promise.resolve(outcome({ cancelled: true }))
        : stack.runner.run(request),
  };

  const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

  assertEquals(code, 130);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);
});

Deno.test('ace up reports a missing container when compose created none', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const runner = {
    run: (request: ProcessRequest) =>
      request.argv.includes('up') ? Promise.resolve(outcome()) : stack.runner.run(request),
  };

  const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

  assertEquals(code, 3);
  assertEquals(envelope(stdout).result.errors, [{ id: 'container_missing' }]);
});

const reportOf = (stdout: string) =>
  (JSON.parse(stdout) as { report: Record<string, unknown> }).report;

Deno.test('down names a missing persistent volume in the report diagnostics', async () => {
  const { project } = await fixture();

  const { code, stdout } = await runAce({
    args: ['down', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0, stdout);

  assertEquals(envelope(stdout).result.data, {
    preservedVolumes: [],
    missingVolumes: [`${composeProject}_records`],
    deletedVolumes: [],
  });

  const report = reportOf(stdout);

  assertEquals(report.diagnostics, [{ id: 'volume_missing', volume: `${composeProject}_records` }]);
  assertEquals(Object.keys(report), ['diagnostics']);
});
