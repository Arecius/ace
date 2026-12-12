import { assert, assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { fail } from '@/core/operation.ts';
import { renderEnvelope } from '@/cli/output.ts';
import { notices } from '@/cli/notices.ts';
import {
  hostEnvironment,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import { createProject, envelope, runAce, testRoot } from './helpers/derivedProject.ts';

const lifecycle = (requests: ProcessRequest[]) =>
  requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');

function answering(
  base: ProcessRunner,
  verb: string,
  answer: (request: ProcessRequest) => ProcessOutcome,
): ProcessRunner {
  return {
    run: (request) =>
      request.argv[0] === 'compose' && composeTail(request.argv)[0] === verb
        ? Promise.resolve(answer(request))
        : base.run(request),
  };
}

const tasks = [
  'tasks: {',
  '  migrate: { service: web, argv: [migrate] },',
  '  fails: { service: web, argv: [fail] },',
  '  shell: { service: web, mode: exec, argv: [sh] },',
  '}',
].join(' ');

const running = (project: string, service = 'web') => ({
  name: `${project}-${service}-1`,
  project,
  service,
  status: 'running',
  hostPorts: {},
});

// The Compose project of a workspace, as the first compose call shows it.
const projectOf = (stack: ReturnType<typeof fakeStack>) => {
  const argv = stack.requests.find((r) => r.argv.includes('--project-name'))?.argv ?? [];

  return argv[argv.indexOf('--project-name') + 1];
};

// ── exec ──────────────────────────────────────────────────────────────────

async function execFixture(exec?: (request: ProcessRequest) => ProcessOutcome) {
  const { project } = await createProject('restored-task', [tasks]);
  const probe = fakeStack();

  await runAce({ args: ['plan', 'up'], cwd: project, runner: probe.runner });

  const stack = fakeStack({ containers: [running(projectOf(probe))] });

  return { project, stack, runner: exec ? answering(stack.runner, 'exec', exec) : stack.runner };
}

Deno.test(
  'an exec that times out is operation_timeout and kills nothing in the container',
  async () => {
    const { project, stack, runner } = await execFixture(() =>
      outcome({ timedOut: true, exitCode: null }),
    );

    const { code, stdout } = await runAce({
      args: ['exec', 'web', '--json', '--', 'sleep', '99'],
      cwd: project,
      runner,
    });

    const parsed = envelope(stdout) as ReturnType<typeof envelope> & {
      report: Record<string, unknown>;
    };

    assertEquals(code, 124);
    assertEquals(parsed.result.errors, [{ id: 'operation_timeout' }]);
    assertEquals(parsed.report.limitations, ['exec_descendants_not_terminated']);
    assertEquals([...stack.containers.keys()].length, 1);
    assertEquals(
      stack.requests.filter((r) => r.argv[0] === 'rm'),
      [],
    );
  },
);

Deno.test(
  'an exec whose child fails is task_failed with exit 5 and the child exit code',
  async () => {
    const { project, runner } = await execFixture(() => outcome({ exitCode: 7 }));

    const { code, stdout } = await runAce({
      args: ['exec', 'web', '--json', '--', 'false'],
      cwd: project,
      runner,
    });

    const parsed = envelope(stdout) as ReturnType<typeof envelope> & {
      report: Record<string, unknown>;
    };

    assertEquals(code, 5);
    assertEquals(parsed.result.errors, [{ id: 'task_failed' }]);
    assertEquals(parsed.report.childExitCode, 7);
  },
);

Deno.test('exec without a command after -- is invalid input and runs nothing', async () => {
  const { project, stack } = await execFixture();

  const { code, stdout } = await runAce({
    args: ['exec', 'web', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 2);
  assertEquals(envelope(stdout).result.errors, [{ id: 'arguments_invalid' }]);
  assertEquals(stack.requests, []);
});

// ── startup tasks ─────────────────────────────────────────────────────────

Deno.test(
  'cancelling during a startup task removes only the task container and exits 130',
  async () => {
    const { project } = await createProject('restored-task', [
      tasks,
      'startup: { tasks: [migrate] }',
    ]);

    const stack = fakeStack({ runOutcome: { cancelled: true } });

    const { code, stdout } = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 130);
    assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);

    // The stack's own containers stay; the task's container is gone.
    assertEquals([...stack.containers.values()].map((c) => c.service).sort(), ['store', 'web']);

    // A witnessed task container needs no name holder.
    const run = stack.requests.find((r) => composeTail(r.argv)[0] === 'run')!;
    const name = run.argv[run.argv.indexOf('--name') + 1];

    assertEquals(
      stack.requests.filter((r) => r.argv[0] === 'rm').map((r) => r.argv),
      [['rm', '--force', `cid-${name}`]],
    );
  },
);

// ── -w selection for tasks ────────────────────────────────────────────────

Deno.test('run and the task listing take -w and name that workspace in the envelope', async () => {
  const { project } = await createProject('restored-task', [tasks]);

  assertEquals(
    (
      await runAce({
        args: ['workspace', 'create', 'blue'],
        cwd: project,
        runner: fakeStack().runner,
      })
    ).code,
    0,
  );

  const stack = fakeStack();

  const base = await runAce({
    args: ['run', 'migrate', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const blue = await runAce({
    args: ['run', 'migrate', '-w', 'blue', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const listing = await runAce({
    args: ['run', '-w', 'blue', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(envelope(base.stdout).workspace, 'default');
  assertEquals(envelope(blue.stdout).workspace, 'blue');
  assertEquals(envelope(listing.stdout).workspace, 'blue');

  const names = stack.requests
    .filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'run')
    .map((r) => r.argv[r.argv.indexOf('--project-name') + 1]);

  assertEquals(names.length, 2);
  assertEquals(names[0].startsWith('ace-shop-default-'), true);
  assertEquals(names[1].startsWith('ace-shop-blue-'), true);
});

Deno.test('exec takes -w and runs in the stack of that workspace', async () => {
  const { project } = await createProject('restored-task', [tasks]);

  await runAce({ args: ['workspace', 'create', 'blue'], cwd: project, runner: fakeStack().runner });

  const stack = fakeStack();

  assertEquals(
    (await runAce({ args: ['up', '-w', 'blue'], cwd: project, runner: stack.runner })).code,
    0,
  );

  const { code, stdout } = await runAce({
    args: ['exec', 'web', '-w', 'blue', '--json', '--', 'ls'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(envelope(stdout).workspace, 'blue');

  const exec = lifecycle(stack.requests).at(-1) as ProcessRequest;

  assertEquals(composeTail(exec.argv), ['exec', '-T', 'web', 'ls']);
  assertEquals(
    exec.argv[exec.argv.indexOf('--project-name') + 1].startsWith('ace-shop-blue-'),
    true,
  );

  // The default workspace has no running stack, so the same exec there has no target.
  const other = await runAce({
    args: ['exec', 'web', '--json', '--', 'ls'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(envelope(other.stdout).result.errors, [{ id: 'target_not_running' }]);
});

// ── every identifier has prose ────────────────────────────────────────────

// Identifiers the code returns: every literal handed to fail(), failWithDetails(), toolFailure(),
// reject(), rejectWith() or rejectTool(), or pushed onto an error list, in src/ (its tests apart).
// What `id:` also names in src/ that is no error: a diagnostic in the report of `ace down`, and
// what `ace doctor` says of a marker that names another workspace and of the folder workspaces a
// project left behind, and the identifiers of notices.
const notErrors = new Set([
  'volume_missing',
  'workspace_marker_mismatch',
  'workspaces_old_folder',
  ...Object.keys(notices).map((key) => key.split(':')[0]),
]);

async function returnedIdentifiers(): Promise<Set<string>> {
  const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'src');
  const found = new Set<string>();

  async function walk(folder: string): Promise<void> {
    for await (const entry of Deno.readDir(folder)) {
      const path = join(folder, entry.name);

      if (entry.isDirectory) {
        if (entry.name !== 'tests') {
          await walk(path);
        }
      } else if (entry.name.endsWith('.ts')) {
        const text = await Deno.readTextFile(path);

        // reject() takes several identifiers at once. One written as an object names its
        // identifier under `id`; the other values of the object are its parameters.
        for (const call of text.matchAll(/\breject\(([^()]*)\)/g)) {
          const given = call[1].replace(
            /\{[^{}]*\}/g,
            (object) => object.match(/\bid:\s*'[^']*'/)?.[0] ?? '',
          );

          for (const literal of given.matchAll(/'([a-z]+(?:_[a-z]+)+)'/g)) {
            found.add(literal[1]);
          }
        }

        for (const pattern of [
          /\bfail\(\s*'([a-z]+(?:_[a-z]+)+)'/g,
          /\bfailWithDetails\(\s*'([a-z]+(?:_[a-z]+)+)'/g,
          /\btoolFailure\(\s*'[^']+',\s*'([a-z]+(?:_[a-z]+)+)'/g,
          /\brejectWith\(\s*'([a-z]+(?:_[a-z]+)+)'/g,
          /\brejectTool\(\s*'[^']+',\s*'([a-z]+(?:_[a-z]+)+)'/g,
          /errors\.push\(\s*'([a-z]+(?:_[a-z]+)+)'/g,
          // An identifier with its parameters: reject({ id: 'x', ... }).
          /\bid:\s*'([a-z]+(?:_[a-z]+)+)'/g,
        ]) {
          for (const match of text.matchAll(pattern)) {
            if (!notErrors.has(match[1])) {
              found.add(match[1]);
            }
          }
        }
      }
    }
  }

  await walk(root);

  return found;
}

const render = (id: string | { id: string; task: string }) =>
  renderEnvelope(
    {
      schemaVersion: 2,
      invocationId: 'i',
      projectId: null,
      workspace: null,
      operation: 'x',
      result: fail(id),
      report: {},
    },
    false,
  );

const fallback = 'Check the project definition and selected operation.';

Deno.test('every identifier the code can return has its own prose', async () => {
  const identifiers = [...(await returnedIdentifiers())].sort();

  assert(identifiers.length > 60, `found ${identifiers.length} identifiers`);

  const missing = identifiers.filter((id) => render(id).includes(fallback));

  assertEquals(missing, []);

  for (const id of identifiers) {
    assert(render(id).startsWith(`${id}: `), id);
  }
});

// ── a real subprocess streams child output ────────────────────────────────

Deno.test('child output reaches stderr while stdout is exactly one envelope', async () => {
  const { base, project } = await createProject('restored-stream', [tasks]);
  const bin = join(base, 'bin');

  await Deno.mkdir(bin);
  await Deno.writeTextFile(
    join(bin, 'docker'),
    [
      '#!/bin/sh',
      'case "$1" in',
      '  ps) exit 0 ;;',
      '  system) printf "HTTP/1.0 200 OK\\r\\n\\r\\n"; exec sleep 25 ;;',
      '  create)',
      '    for word in "$@"; do',
      '      case "$word" in',
      // eslint-disable-next-line no-template-curly-in-string -- POSIX shell parameter expansion
      '        com.docker.compose.project=*) project=${word#*=} ;;',
      // eslint-disable-next-line no-template-curly-in-string -- POSIX shell parameter expansion
      '        dev.ace.operation=*) operation=${word#*=} ;;',
      '      esac',
      '    done',
      '    printf "%s\\n%s\\n" "$project" "$operation" > "$0.holder"',
      '    echo standin-1; exit 0 ;;',
      '  container)',
      '    { read -r project; read -r operation; } < "$0.holder"',
      '    printf \'[{"Id":"standin-1","Config":{"Labels":{"com.docker.compose.project":"%s","dev.ace.operation":"%s","dev.ace.standin":"true"}}}]\' "$project" "$operation"',
      '    exit 0 ;;',
      '  rm) rm -f "$0.holder"; exit 0 ;;',
      '  compose)',
      '    project=; previous=',
      '    for word in "$@"; do',
      '      [ "$previous" = --project-name ] && project=$word',
      '      previous=$word',
      '    done',
      '    for word in "$@"; do',
      '      case "$word" in',
      '        config) printf \'{"services":{"web":{"image":"nginx","ports":[{"target":80,"published":"%s","host_ip":"127.0.0.1","protocol":"tcp"}]},"store":{"image":"busybox","volumes":[{"type":"volume","source":"records","target":"/data"}]}},"volumes":{"records":{"name":"%s_records"}},"networks":{"default":{"name":"%s_default"}}}\' "$ACE_PORT_WEB" "$project" "$project"; exit 0 ;;',
      '        run) echo child-stdout-marker; echo child-stderr-marker >&2; exit 7 ;;',
      '      esac',
      '    done ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  const sourceRoot = dirname(dirname(fromFileUrl(import.meta.url)));
  const runner = createProcessRunner();

  const cacheInfo = await runner.run({
    executable: Deno.execPath(),
    argv: ['info', '--json', '--no-config'],
    cwd: base,
    env: hostEnvironment(),
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 10000,
    signal: new AbortController().signal,
  });

  const result = await runner.run({
    executable: Deno.execPath(),
    argv: [
      'run',
      '--no-prompt',
      '--allow-read',
      '--allow-env',
      `--allow-write=${testRoot}`,
      '--allow-net=127.0.0.1,0.0.0.0,[::]',
      '--allow-run=docker,git,/bin/sh,/bin/bash',
      join(sourceRoot, 'src', 'cli.ts'),
      'run',
      'fails',
      '--json',
      '--quiet',
    ],
    cwd: project,
    env: {
      ...hostEnvironment(),
      PATH: `${bin}:${dirname(Deno.execPath())}:/bin:/usr/bin`,
      DENO_DIR: JSON.parse(cacheInfo.stdout).denoDir,
    },
    stdin: 'closed',
    output: 'capture',
    timeoutMs: 30000,
    signal: new AbortController().signal,
  });

  assertEquals(result.exitCode, 5, result.stderr + result.stdout);
  assertEquals(result.stderr.includes('child-stdout-marker'), true);
  assertEquals(result.stderr.includes('child-stderr-marker'), true);
  assertEquals(result.stdout.includes('marker'), false);
  assertEquals(result.stdout.trim().split('\n').length, 1);
  assertEquals(JSON.parse(result.stdout).result.errors, [{ id: 'task_failed' }]);
  assertEquals(JSON.parse(result.stdout).report.childExitCode, 7);
});

Deno.test('owner cancellation timeout names colon tasks and explains the bound', () => {
  const text = render({ id: 'stack_task_cancel_timeout', task: 'test:unit' });
  assert(text.includes('test:unit'));
  assert(text.includes('30 seconds'));
  assertEquals(text.includes(fallback), false);
});

Deno.test(
  'exec passes piped or redirected input to the command, and the terminal only when Ace has one on both ends',
  async () => {
    const execs: ProcessRequest[] = [];

    const { project, runner } = await execFixture((request) => {
      execs.push(request);

      return outcome({ stdout: 'hello\n' });
    });

    const piped = await runAce({ args: ['exec', 'web', 'cat'], cwd: project, runner });

    const fromTerminal = await runAce({
      args: ['exec', 'web', 'cat'],
      cwd: project,
      runner,
      inputIsTerminal: true,
    });

    const onTerminal = { cwd: project, runner, inputIsTerminal: true, outputIsTerminal: true };
    const shell = await runAce({ args: ['exec', 'web', 'bash'], ...onTerminal });
    const asJson = await runAce({ args: ['exec', 'web', '--json', '--', 'bash'], ...onTerminal });

    assertEquals([piped.code, fromTerminal.code, shell.code, asJson.code], [0, 0, 0, 0]);

    assertEquals(
      execs.map((r) => [
        r.argv.slice(r.argv.indexOf('exec')).join(' '),
        r.stdin,
        r.output,
        r.timeoutMs,
      ]),
      [
        ['exec -T web cat', 'inherit', 'stream', 86400000],
        ['exec -T web cat', 'closed', 'stream', 86400000],
        ['exec web bash', 'inherit', 'inherit', null],
        ['exec -T web bash', 'closed', 'stream', 86400000],
      ],
    );
  },
);
