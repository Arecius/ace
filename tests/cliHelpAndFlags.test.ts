import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { createProject, envelope, runAce } from './helpers/derivedProject.ts';

// ── help ──────────────────────────────────────────────────────────────────

Deno.test(
  'help lists the up, workspace remove and doctor commands with their options',
  async () => {
    const { project } = await createProject('restored-cli');

    const { code, stdout } = await runAce({
      args: ['help'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 0);

    // Each usage starts a line, after the two-space indent of its section.
    const usages = stdout.split('\n').map((line) => line.trim().split(/ {2,}/)[0]);

    for (const usage of [
      'up [service ...] [--branch repo:branch] [--seed-strategy reflink|overlay|copy] [-f]',
      'workspace remove <name> [--delete-data] [--discard-source] [--yes]',
      'doctor',
    ]) {
      assert(usages.includes(usage), usage);
    }

    for (const option of [
      '-w, --workspace <name>',
      '--json, --format json',
      '--quiet',
      '-h, --help',
    ]) {
      assert(usages.includes(option), option);
    }
  },
);

// ── flags on the wrong command ────────────────────────────────────────────

Deno.test('flags that belong to one command are invalid on every other', async () => {
  const { project } = await createProject('restored-cli');

  for (const args of [
    ['status', '--delete-data'],
    ['status', '--discard-source'],
    ['up', '--delete-data'],
    ['doctor', 'extra'],
  ]) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 2, args.join(' '));
    assertEquals(stdout.trim().split('\n').length, 1);
    assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }], args.join(' '));
    assertEquals(stack.requests, [], args.join(' '));
  }
});

Deno.test('workspace remove needs one name and takes no -w', async () => {
  const { project } = await createProject('restored-cli');

  for (const args of [
    ['workspace', 'remove'],
    ['workspace', 'remove', 'a', 'b'],
    ['workspace', 'remove', 'a', '-w', 'b'],
  ]) {
    const stack = fakeStack();

    const { code, stdout } = await runAce({
      args: [...args, '--yes', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 2, args.join(' '));
    assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }], args.join(' '));
    assertEquals(stack.requests, [], args.join(' '));
  }
});

// ── envelope of a real command ────────────────────────────────────────────

Deno.test(
  'ace up --json prints one envelope with its schema version and invocation id',
  async () => {
    const { project } = await createProject('restored-cli');

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    const parsed = JSON.parse(stdout);

    assertEquals(code, 0);
    assertEquals(stdout.trim().split('\n').length, 1);
    assertEquals(parsed.schemaVersion, 2);
    assertEquals(typeof parsed.invocationId, 'string');
    assertEquals(parsed.invocationId.length, 36);
    assertEquals(Object.keys(parsed).sort(), [
      'invocationId',
      'operation',
      'projectId',
      'report',
      'result',
      'schemaVersion',
      'workspace',
    ]);
  },
);

// ── -w from inside another workspace ──────────────────────────────────────

Deno.test('-w picks a sibling workspace of the same project from inside another one', async () => {
  const { base, project } = await createProject('restored-cli');

  for (const name of ['blue', 'green']) {
    assertEquals(
      (
        await runAce({
          args: ['workspace', 'create', name],
          cwd: project,
          runner: fakeStack().runner,
        })
      ).code,
      0,
    );
  }

  const blue = join(base, 'shop-workspaces', 'blue');
  const stack = fakeStack();

  const inside = await runAce({
    args: ['status', '--json'],
    cwd: blue,
    runner: stack.runner,
  });

  const sibling = await runAce({
    args: ['status', '-w', 'green', '--json'],
    cwd: blue,
    runner: stack.runner,
  });

  const home = await runAce({
    args: ['status', '-w', 'default', '--json'],
    cwd: blue,
    runner: stack.runner,
  });

  assertEquals(envelope(inside.stdout).workspace, 'blue');
  assertEquals(envelope(sibling.stdout).workspace, 'green');
  assertEquals(envelope(home.stdout).workspace, 'default');

  const names = stack.requests
    .filter(
      (r) =>
        r.argv[0] === 'ps' && r.argv.some((a) => a.startsWith('label=com.docker.compose.project=')),
    )
    .map(
      (r) => r.argv.find((a) => a.startsWith('label=com.docker.compose.project='))?.split('=')[2],
    );

  assertEquals(names.length >= 3, true);
  assertEquals(names[0]?.startsWith('ace-shop-blue-'), true);
});

Deno.test(
  '-w of a workspace that does not exist is workspace_not_found for every command',
  async () => {
    const { project } = await createProject('restored-cli');

    for (const args of [
      ['status'],
      ['down'],
      ['logs'],
      ['restart'],
      ['open', '--print'],
      ['plan', 'up'],
    ]) {
      const stack = fakeStack();

      const { code, stdout } = await runAce({
        args: [...args, '-w', 'ghost', '--json'],
        cwd: project,
        runner: stack.runner,
      });

      assertEquals(code, 3, args.join(' '));
      assertEquals(envelope(stdout).result.errors, [{ id: 'workspace_not_found' }], args.join(' '));
      assertEquals(
        stack.requests.filter((r) => r.argv[0] === 'compose'),
        [],
        args.join(' '),
      );
    }
  },
);

// ── Docker output limits ──────────────────────────────────────────────────

Deno.test(
  'a truncated container listing is docker_output_invalid, not a partial list',
  async () => {
    const { project } = await createProject('restored-cli');
    const stack = fakeStack();

    const runner: ProcessRunner = {
      run: (request: ProcessRequest) =>
        request.argv[0] === 'ps'
          ? Promise.resolve(
              outcome({ stdout: 'abc123\nabc1', truncated: true } as Partial<ProcessOutcome>),
            )
          : stack.runner.run(request),
    };

    const { code, stdout } = await runAce({
      args: ['status', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(code, 4);
    assertEquals(envelope(stdout).result.errors, [{ id: 'docker_output_invalid' }]);
  },
);

// A real Docker prints every field of a container; one with a large environment is far beyond the
// 64 KiB Ace captures. Ace therefore asks for the fields it reads and nothing else.
function dockerWithLargeContainer(): { runner: ProcessRunner; requests: ProcessRequest[] } {
  const stack = fakeStack();
  const requests: ProcessRequest[] = [];
  const name = 'ace-shop-default-x-web-1';

  const compact = JSON.stringify([
    {
      Id: 'abc',
      Name: `/${name}`,
      Config: { Labels: { 'com.docker.compose.service': 'web' } },
      HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '24567' }] } },
      State: { Status: 'running', ExitCode: 0 },
    },
  ]);

  const everything = JSON.stringify([
    { Id: 'abc', Config: { Env: ['x'.repeat(70000)] }, State: { Status: 'running', ExitCode: 0 } },
  ]);

  const runner: ProcessRunner = {
    run: (request: ProcessRequest) => {
      requests.push(request);

      if (request.argv[0] === 'ps' && request.argv.join(' ').includes('compose.project=')) {
        return Promise.resolve(outcome({ stdout: 'abc\n' }));
      }

      if (request.argv[0] === 'container' && request.argv[1] === 'inspect') {
        // Without a --format Docker prints everything and the capture limit cuts it off.
        return Promise.resolve(
          request.argv.includes('--format')
            ? outcome({ stdout: compact })
            : outcome({ stdout: everything.slice(0, 65536), truncated: true }),
        );
      }

      return stack.runner.run(request);
    },
  };

  return { runner, requests };
}

Deno.test(
  'a container with more than 64 KiB of inspect data still reports status and ports',
  async () => {
    const { project } = await createProject('restored-cli');
    const { runner, requests } = dockerWithLargeContainer();

    const { code, stdout } = await runAce({
      args: ['status', '--json'],
      cwd: project,
      runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(envelope(stdout).result.data, {
      variant: { name: null, set: {} },
      services: [
        { service: 'web', containerId: 'abc', state: 'running', exitCode: 0 },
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

    const inspects = requests.filter((r) => r.argv[1] === 'inspect');

    assertEquals(inspects.length > 0, true);
    assertEquals(
      inspects.every((r) => r.argv.includes('--format')),
      true,
    );
  },
);

Deno.test('the ports of a large container are reused by the next up', async () => {
  const { project } = await createProject('restored-cli');
  const { runner } = dockerWithLargeContainer();
  const { stdout } = await runAce({ args: ['plan', 'up', '--json'], cwd: project, runner });

  assertEquals((envelope(stdout).result.data as { ports: unknown }).ports, [
    { key: 'web', port: 24567 },
  ]);
});

Deno.test(
  'inspect output that is not JSON is docker_output_invalid with the tool and its text',
  async () => {
    const { project } = await createProject('restored-cli');
    const stack = fakeStack();

    const runner: ProcessRunner = {
      run: (request: ProcessRequest) => {
        if (request.argv[1] === 'inspect') {
          return Promise.resolve(outcome({ stdout: 'not json at all', stderr: 'warning: odd' }));
        }

        if (request.argv[0] === 'ps' && request.argv.join(' ').includes('compose.project=')) {
          return Promise.resolve(outcome({ stdout: 'abc\n' }));
        }

        return stack.runner.run(request);
      },
    };

    const { code, stdout } = await runAce({
      args: ['status', '--json'],
      cwd: project,
      runner,
    });

    const { result } = JSON.parse(stdout);

    assertEquals(code, 4);
    assertEquals(result.errors, [{ id: 'docker_output_invalid' }]);
    assertEquals(result.details, {
      stderr: 'warning: odd',
      exitCode: 0,
      truncated: false,
      tool: 'docker',
    });
  },
);

// ── human output ──────────────────────────────────────────────────────────

Deno.test('without --json a command prints readable lines and no trace events', async () => {
  const { project } = await createProject('restored-cli');
  const stack = fakeStack();

  await runAce({ args: ['up', '--json'], cwd: project, runner: stack.runner });

  const { code, stdout, stderr } = await runAce({
    args: ['status'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(stdout.split('\n')[0], 'shop · default');
  assert(/^ {2}web +running$/m.test(stdout), stdout);
  assert(!stdout.includes('{'), stdout);
  assertEquals(stderr, '');
});

Deno.test('with --json the trace events go to stderr unless --quiet', async () => {
  const { project } = await createProject('restored-cli');
  const stack = fakeStack();

  const loud = await runAce({ args: ['status', '--json'], cwd: project, runner: stack.runner });

  const quiet = await runAce({
    args: ['status', '--json', '--quiet'],
    cwd: project,
    runner: stack.runner,
  });

  const events = loud.stderr
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));

  assert(events.some((event) => event.operation === 'Stacks.Status'));
  assertEquals(quiet.stderr, '');
});
