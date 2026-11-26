import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fakeStack } from './helpers/fake-docker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derived-project.ts';

// The keys of the report of `ace run`, `ace up` and `ace down`, in the order they are written: a
// program reading --json sees the same report whoever writes it.

const composeProject = await fixtureProjectName('order');

const tasks = [
  'tasks: {',
  '  migrate: { service: web, argv: [migrate] },',
  '  seed: { service: web, dependsOn: [migrate], argv: [seed] },',
  '}',
].join(' ');

const web = {
  name: `${composeProject}-web-1`,
  project: composeProject,
  service: 'web',
  status: 'running',
  hostPorts: { '80/tcp': '38080' },
};

const reportOf = (stdout: string) =>
  (JSON.parse(stdout) as { report: Record<string, unknown> }).report;

const fixture = () => createProject('order', [tasks]);

Deno.test('ace run --json: the report of a run that went through, in order', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ containers: [web] });

  const { code, stdout } = await runAce({
    args: ['run', 'seed', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'removedContainers',
  ]);

  assertEquals(report.task, 'seed');
  assertEquals(report.order, ['migrate', 'seed']);
  assertEquals(report.completed, ['migrate', 'seed']);
  assertEquals(report.halted, []);
  assertEquals(report.cleanupComplete, true);
  assertEquals(report.removedContainers, []);
  assertEquals(envelope(stdout).result.data, { task: 'seed', completed: ['migrate', 'seed'] });
});

Deno.test('ace run --json: the report of a failing task, with its exit code', async () => {
  const { project } = await fixture();
  const stack = fakeStack({ containers: [web], runOutcome: { exitCode: 7 } });

  const { code, stdout } = await runAce({
    args: ['run', 'seed', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 5, stdout);
  assertEquals(envelope(stdout).result.errors, [{ id: 'task_failed' }]);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'childExitCode',
    'removedContainers',
  ]);

  assertEquals(report.completed, []);
  assertEquals(report.halted, ['seed']);
  assertEquals(report.childExitCode, 7);
  assertEquals(report.cleanupComplete, true);
});

Deno.test('ace run --json: a refusal before the run starts leaves the report empty', async () => {
  const { project } = await fixture();

  const { code, stdout } = await runAce({
    args: ['run', 'ghost', '--json'],
    cwd: project,
    runner: fakeStack({ containers: [web] }).runner,
  });

  assertEquals(code === 0, false, stdout);
  assertEquals(envelope(stdout).result.errors, [{ id: 'task_unknown' }]);
  assertEquals(reportOf(stdout), {});
});

Deno.test('ace run --json: the report of a cancelled run', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [web],
    runOutcome: { cancelled: true, exitCode: null },
    runLeavesNothing: true,
  });

  const { code, stdout } = await runAce({
    args: ['run', 'seed', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  await stack.settled();

  assertEquals(code, 130, stdout);
  assertEquals(envelope(stdout).result.errors, [{ id: 'operation_cancelled' }]);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'removedContainers',
  ]);

  assertEquals(report.halted, ['seed']);
  assertEquals(report.cleanupComplete, true);
});

Deno.test('ace run --json: the report of a cleanup that could not finish', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [web],
    runOutcome: { cancelled: true, exitCode: null },
    failRemove: true,
  });

  const { code, stdout } = await runAce({
    args: ['run', 'migrate', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  await stack.settled();

  assertEquals(code, 6, stdout);

  assertEquals(envelope(stdout).result.errors, [
    { id: 'operation_cancelled' },
    { id: 'cleanup_incomplete' },
  ]);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'task',
    'order',
    'completed',
    'halted',
    'cleanupComplete',
    'removedContainers',
    'cleanupPending',
  ]);

  assertEquals(report.cleanupComplete, false);
  assertEquals((report.cleanupPending as string[]).length, 1);
});

// The fake engine cannot say its CPUs, so the shard run is refused before any shard starts.
Deno.test('ace run --json: the report of a shard run refused before it starts', async () => {
  const { project } = await createProject('order', [
    'tasks: { suite: { service: web, argv: [suite], parallel: { shards: 2 } } }',
  ]);

  Deno.env.set('ACE_SLOTS_DIR', join(await Deno.makeTempDir(), 'slots'));

  const { code, stdout } = await runAce({
    args: ['run', 'suite', '--json'],
    cwd: project,
    runner: fakeStack({ containers: [web] }).runner,
  });

  assertEquals(code === 0, false, stdout);
  assertEquals(envelope(stdout).result.errors, [{ id: 'docker_info_failed' }]);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), ['task', 'order', 'completed', 'halted', 'cleanupComplete']);
  assertEquals([report.order, report.completed, report.halted], [['suite'], [], []]);
  assertEquals(report.cleanupComplete, true);
});

const startupTasks = [
  'tasks: { migrate: { service: web, argv: [migrate] }, seed: { service: web, argv: [seed] } }',
  'startup: { tasks: [migrate, seed] }',
];

Deno.test('ace up --json: the report with startup tasks, in order', async () => {
  const { project } = await createProject('orderup', startupTasks);

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0, stdout);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'setup',
    'readinessUnverified',
    'startupTasks',
    'task',
    'order',
    'cleanupComplete',
    'removedContainers',
  ]);

  assertEquals(report.startupTasks, ['migrate', 'seed']);
  assertEquals([report.task, report.order], ['seed', ['seed']]);
});

Deno.test('ace up --json: the report of a failing startup task, in order', async () => {
  const { project } = await createProject('orderup', startupTasks);

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: fakeStack({ runOutcome: { exitCode: 7 } }).runner,
  });

  assertEquals(code, 5, stdout);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), [
    'setup',
    'readinessUnverified',
    'startupTasks',
    'task',
    'order',
    'cleanupComplete',
    'childExitCode',
    'removedContainers',
    'startupFailed',
  ]);

  assertEquals(report.startupTasks, []);
  assertEquals(
    [report.task, report.childExitCode, report.startupFailed],
    ['migrate', 7, 'migrate'],
  );
});

Deno.test('ace down --json: the report of leftovers that could not be removed', async () => {
  const { project } = await fixture();

  const stack = fakeStack({
    containers: [
      web,
      {
        name: `${composeProject}-web-standin`,
        project: composeProject,
        service: 'web',
        status: 'created',
        hostPorts: {},
        labels: { 'dev.ace.standin': 'true', 'dev.ace.operation': 'old' },
      },
    ],
    failRemove: true,
  });

  const { stdout } = await runAce({ args: ['down', '--json'], cwd: project, runner: stack.runner });

  assertEquals(envelope(stdout).result.errors, [{ id: 'cleanup_incomplete' }]);

  const report = reportOf(stdout);

  assertEquals(Object.keys(report), ['cleanupComplete', 'cleanupPending']);
  assertEquals(report.cleanupComplete, false);
  assertEquals(report.cleanupPending, [`/${composeProject}-web-standin`]);
});
