import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { resolveOpener } from '@/stacks/operations/open.ts';
import { composeTail, fakeStack, outcome } from './helpers/fake-docker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derived-project.ts';

const composeProject = await fixtureProjectName('restored-stack');

const lifecycle = (requests: ProcessRequest[]) =>
  requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');

const verbOf = (request: ProcessRequest) =>
  request.argv[0] === 'compose' ? composeTail(request.argv)[0] : request.argv[0];

// The fake Docker, except that the given compose verb answers with `answer`; an answer can wait for
// the caller's AbortSignal, which is how an attached command is ended.
function answering(
  base: ProcessRunner,
  verb: string,
  answer: (request: ProcessRequest) => ProcessOutcome | Promise<ProcessOutcome>,
): ProcessRunner {
  return {
    run: async (request) =>
      request.argv[0] === 'compose' && verbOf(request) === verb
        ? succeed(await answer(request))
        : base.run(request),
  };
}

// An attached command: it runs until the caller's AbortSignal ends it, and `reached` settles once
// it has started, so a test aborts a command that is running and not one still on its way.
function attached() {
  let started = () => {};

  const reached = new Promise<void>((resolve) => {
    started = resolve;
  });

  const answer = (request: ProcessRequest) =>
    new Promise<ProcessOutcome>((resolve) => {
      started();

      // As the real runner does, a signal that was aborted before the start cancels at once.
      if (request.signal.aborted) {
        resolve(outcome({ cancelled: true }));
      }

      request.signal.addEventListener('abort', () => resolve(outcome({ cancelled: true })), {
        once: true,
      });
    });

  return { reached, answer };
}

async function fixture(extra: string[] = []) {
  return createProject('restored-stack', extra);
}

// ── ace up, readiness ─────────────────────────────────────────────────────

// The services `ace up --json` started, with their containers and readiness.
async function startStack(project: string, runner: ProcessRunner, services: string[] = []) {
  const { stdout } = await runAce({ args: ['up', ...services, '--json'], cwd: project, runner });

  return (envelope(stdout).result.data as { services: unknown }).services;
}

Deno.test('up --json starts the named root and reports readiness in one envelope', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['up', 'web', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(stdout.trim().split('\n').length, 1);

  const parsed = JSON.parse(stdout);

  assertEquals(parsed.schemaVersion, 2);
  assertEquals(typeof parsed.invocationId, 'string');
  assertEquals(parsed.operation, 'Workspaces.Up');
  assertEquals(parsed.result.success, true);
  assertEquals(parsed.report.readinessUnverified, true);

  const [up] = lifecycle(stack.requests);

  assertEquals(composeTail(up.argv), ['up', '-d', 'web']);
  assertEquals(up.timeoutMs, 120000);

  assertEquals(parsed.result.data.services, [
    { service: 'web', containerId: `cid-${composeProject}-web-1`, state: 'unverified' },
  ]);
});

Deno.test('a container with a healthcheck is ready, one without is unverified', async () => {
  const { project } = await fixture();
  const started = await startStack(project, fakeStack({ health: { web: 'healthy' } }).runner);

  assertEquals(started, [
    { service: 'web', containerId: `cid-${composeProject}-web-1`, state: 'ready' },
    { service: 'store', containerId: `cid-${composeProject}-store-1`, state: 'unverified' },
  ]);

  const allHealthy = fakeStack({ health: { web: 'healthy', store: 'healthy' } });

  const second = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: allHealthy.runner,
  });

  assertEquals(JSON.parse(second.stdout).report.readinessUnverified, false);
});

Deno.test('an unhealthy container fails up with readiness_unhealthy', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ health: { web: 'unhealthy' } });

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 3);
  assertEquals(envelope(stdout).result.errors, [{ id: 'readiness_unhealthy' }]);
});

Deno.test(
  'a service others wait on with service_completed_successfully is a one-shot',
  async () => {
    const { project } = await fixture();
    const started = await startStack(project, fakeStack({ oneShots: { store: 0 } }).runner);

    assertEquals(started, [
      // The one-shot is a dependency, so it comes first.
      { service: 'store', containerId: `cid-${composeProject}-store-1`, state: 'exited' },
      { service: 'web', containerId: `cid-${composeProject}-web-1`, state: 'unverified' },
    ]);

    const failing = fakeStack({ oneShots: { store: 3 } });

    const run = await runAce({
      args: ['up', '--json'],
      cwd: project,
      runner: failing.runner,
    });

    assertEquals(envelope(run.stdout).result.errors, [{ id: 'task_failed' }]);
  },
);

Deno.test('a compose up that times out is operation_timeout with exit 124', async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const runner = answering(stack.runner, 'up', () => outcome({ timedOut: true, exitCode: null }));
  const { code, stdout } = await runAce({ args: ['up', '--json'], cwd: project, runner });

  assertEquals(code, 124);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_timeout' }]);
  assertEquals(lifecycle(stack.requests).length, 0);
});

Deno.test('the up request carries a 120 second deadline', async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const seen: (number | null)[] = [];

  const runner = answering(stack.runner, 'up', (request) => {
    seen.push(request.timeoutMs);

    return outcome();
  });

  await runAce({ args: ['up'], cwd: project, runner });

  assertEquals(seen, [120000]);
});

Deno.test('up -w new keeps the workspace it created when compose up fails', async () => {
  const { base, project } = await fixture();
  const stack = fakeStack({ failCompose: { verb: 'up', exitCode: 1, stderr: 'boom' } });

  const { code, stdout } = await runAce({
    args: ['up', '-w', 'fresh', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 4);
  assertEquals(envelope(stdout).result.errors, [{ id: 'compose_failed' }]);
  assertEquals(lifecycle(stack.requests).length, 1);

  const workspace = join(base, 'shop-workspaces', 'fresh');

  assertEquals(
    JSON.parse(await Deno.readTextFile(join(workspace, '.ace', 'workspace.json'))).workspace,
    'fresh',
  );

  // A retry continues in the same workspace instead of creating it again.
  const retry = await runAce({
    args: ['up', '-w', 'fresh', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(retry.code, 0);
  assertEquals((envelope(retry.stdout).result.data as { created: boolean }).created, false);
});

// ── status, logs ──────────────────────────────────────────────────────────

Deno.test('a container whose healthcheck fails is reported unhealthy', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: {},
        health: 'unhealthy',
      },
    ],
  });

  const { stdout } = await runAce({
    args: ['status', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals((envelope(stdout).result.data as { services: unknown }).services, [
    { service: 'web', containerId: `cid-${composeProject}-web-1`, state: 'unhealthy', exitCode: 0 },
    { service: 'store', containerId: null, state: 'absent', exitCode: null },
  ]);
});

Deno.test('logs passes a custom --tail and follows with a deadline no wait can reach', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  await runAce({
    args: ['logs', 'web', '--tail', '5'],
    cwd: project,
    runner: stack.runner,
  });

  await runAce({
    args: ['logs', '--follow', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const [tail, follow] = lifecycle(stack.requests);

  assertEquals(composeTail(tail.argv), ['logs', '--tail', '5', 'web']);
  assertEquals(composeTail(follow.argv), ['logs', '--follow', '--tail', '200']);
  assertEquals(follow.timeoutMs, 2 ** 31 - 1);
  assertEquals(tail.timeoutMs, 120000);
});

Deno.test("following logs ends on the caller's AbortSignal with operation_cancelled", async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const controller = new AbortController();
  const command = attached();
  const runner = answering(stack.runner, 'logs', command.answer);

  const pending = runAce({
    args: ['logs', '--follow', '--tail', '20', '--json'],
    cwd: project,
    runner,
    signal: controller.signal,
  });

  // A run that ends before the command starts fails the assertions below instead of waiting.
  await Promise.race([command.reached, pending]);

  controller.abort();

  const { code, stdout } = await pending;

  assertEquals(code, 130);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);
});

// ── start ─────────────────────────────────────────────────────────────────

Deno.test('start reports the exit code of compose up in the failure details', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    failCompose: { verb: 'up', exitCode: 3, stderr: 'port is already allocated' },
  });

  const { code, stdout } = await runAce({
    args: ['start', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  const { result } = JSON.parse(stdout);

  assertEquals(code, 4);
  assertEquals(result.errors, [{ id: 'compose_failed' }]);
  assertEquals(result.details, {
    stderr: 'port is already allocated',
    exitCode: 3,
    truncated: false,
    tool: 'docker compose',
  });
});

Deno.test('a cancelled start is operation_cancelled', async () => {
  const { project } = await fixture();

  const runner = answering(fakeStack().runner, 'up', () =>
    outcome({ cancelled: true, exitCode: null }),
  );

  const { code, stdout } = await runAce({ args: ['start', '--json'], cwd: project, runner });

  assertEquals(code, 130);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);
});

Deno.test('an attached start runs until the AbortSignal ends it', async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const controller = new AbortController();
  const command = attached();
  const runner = answering(stack.runner, 'up', command.answer);

  const pending = runAce({
    args: ['start', '--json'],
    cwd: project,
    runner,
    signal: controller.signal,
  });

  // A run that ends before the command starts fails the assertions below instead of waiting.
  await Promise.race([command.reached, pending]);

  assertEquals(lifecycle(stack.requests).length, 0);
  controller.abort();

  const { code, stdout } = await pending;

  assertEquals(code, 130);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);
});

// ── open ──────────────────────────────────────────────────────────────────

const isOpener = (request: ProcessRequest) => request.executable !== 'docker';

Deno.test(
  'the opener is started with the URL only, no input, captured output and its own env',
  async () => {
    const { project } = await fixture();
    const stack = fakeStack();

    await runAce({ args: ['open'], cwd: project, runner: stack.runner });

    const opener = resolveOpener();
    const [request] = stack.requests.filter(isOpener);

    assert(opener);
    assertEquals(request.executable, opener.executable);
    assertEquals(request.argv, ['http://127.0.0.1:38080/']);
    assertEquals(request.stdin, 'closed');
    assertEquals(request.output, 'capture');
    assertEquals(request.env, opener.env);
    assertEquals(request.timeoutMs, 10000);
    assertEquals(request.cwd, project);
  },
);

Deno.test('open without --print renders the result, not a bare URL', async () => {
  const { project } = await fixture();
  const stack = fakeStack();
  const { stdout } = await runAce({ args: ['open'], cwd: project, runner: stack.runner });

  assertEquals(stdout, 'Opened http://127.0.0.1:38080/\n');
  assertEquals(stack.requests.filter(isOpener).length, 1);
});

Deno.test('open --json without --print is one envelope and still launches the opener', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['open', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(stdout.trim().split('\n').length, 1);
  assertEquals(envelope(stdout).operation, 'Stacks.Open');
  assertEquals(envelope(stdout).result.data, { endpoint: 'web', url: 'http://127.0.0.1:38080/' });
  assertEquals(stack.requests.filter(isOpener).length, 1);
});

Deno.test('a failing opener is opener_failed with its own message and exit code', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const runner: ProcessRunner = {
    run: (request) =>
      isOpener(request)
        ? Promise.resolve(
            succeed(outcome({ exitCode: 1, stderr: 'no application knows how to open' })),
          )
        : stack.runner.run(request),
  };

  const { code, stdout } = await runAce({ args: ['open', '--json'], cwd: project, runner });
  const { result } = JSON.parse(stdout);

  assertEquals(code, 3);
  assertEquals(result.errors, [{ id: 'opener_failed' }]);
  assertEquals(result.details, {
    stderr: 'no application knows how to open',
    exitCode: 1,
    truncated: false,
    tool: 'browser opener',
  });
});

// ── restart ───────────────────────────────────────────────────────────────

Deno.test('restart --json is one envelope naming the services it restarted', async () => {
  const { project } = await fixture();

  const { code, stdout } = await runAce({
    args: ['restart', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  const parsed = JSON.parse(stdout);

  assertEquals(code, 0);
  assertEquals(stdout.trim().split('\n').length, 1);
  assertEquals([parsed.schemaVersion, typeof parsed.invocationId], [2, 'string']);
  assertEquals(parsed.operation, 'Stacks.Restart');
  assertEquals(parsed.result.data, { services: ['web', 'store'] });
});
