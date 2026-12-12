import { assertEquals } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import type { ProcessRequest } from '@/infrastructure/process/request.ts';
import { Load } from '@/projects/operations/load.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import { createProject, envelope, runAce } from './helpers/derivedProject.ts';
import { resultOf } from './helpers/result.ts';

const tasks = [
  'tasks: {',
  '  test: { service: web, script: bin/test.sh },',
  '  bare: { service: web, script: test.sh },',
  '  dotted: { service: web, script: ./bin/test.sh },',
  '  locked: { service: web, script: bin/test.sh, forwardArgs: none },',
  '  shell: { service: web, mode: exec, script: bin/shell.sh },',
  '  plain: { service: web, argv: [echo] },',
  '}',
].join(' ');

const lifecycle = (requests: ProcessRequest[]) =>
  requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] !== 'config');

async function fixture(extra: string[] = [tasks]) {
  return createProject('script-tasks', extra);
}

const runTail = (stack: ReturnType<typeof fakeStack>) =>
  lifecycle(stack.requests)
    .filter((r) => composeTail(r.argv)[0] === 'run')
    .map((r) => r.argv.slice(r.argv.indexOf('web')));

// ── what runs ─────────────────────────────────────────────────────────────

Deno.test('a script task runs the script path as written inside the service', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  assertEquals(
    (await runAce({ args: ['run', 'test'], cwd: project, runner: stack.runner })).code,
    0,
  );

  assertEquals(runTail(stack), [['web', 'bin/test.sh']]);
});

Deno.test('a script without a directory part is made explicitly relative', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  await runAce({ args: ['run', 'bare'], cwd: project, runner: stack.runner });
  await runAce({ args: ['run', 'dotted'], cwd: project, runner: stack.runner });

  assertEquals(runTail(stack), [
    ['web', './test.sh'],
    ['web', './bin/test.sh'],
  ]);
});

Deno.test('arguments after -- are forwarded to a script task by default', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const { code } = await runAce({
    args: ['run', 'test', '--', '--fast', 'a b'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0);
  assertEquals(runTail(stack), [['web', 'bin/test.sh', '--fast', 'a b']]);
});

Deno.test('forwardArgs: none on a script task refuses forwarded arguments', async () => {
  const { project } = await fixture();
  const stack = fakeStack();

  const refused = await runAce({
    args: ['run', 'locked', '--json', '--', 'x'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(refused.code, 2);
  assertEquals(envelope(refused.stdout).result.errors, [{ id: 'task_arguments_not_allowed' }]);
  assertEquals(lifecycle(stack.requests), []);

  assertEquals(
    (await runAce({ args: ['run', 'locked'], cwd: project, runner: stack.runner })).code,
    0,
  );

  assertEquals(runTail(stack), [['web', 'bin/test.sh']]);
});

Deno.test('an argv task still refuses forwarded arguments unless it appends', async () => {
  const { project } = await fixture();

  const refused = await runAce({
    args: ['run', 'plain', '--json', '--', 'x'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(refused.stdout).result.errors, [{ id: 'task_arguments_not_allowed' }]);
});

Deno.test('a script task in exec mode runs the script in the running service', async () => {
  const { project } = await fixture();
  const probe = fakeStack();

  await runAce({ args: ['plan', 'up'], cwd: project, runner: probe.runner });

  const name = probe.requests.find((r) => r.argv.includes('--project-name'))?.argv ?? [];
  const composeProject = name[name.indexOf('--project-name') + 1];

  const stack = fakeStack({
    containers: [
      {
        name: `${composeProject}-web-1`,
        project: composeProject,
        service: 'web',
        status: 'running',
        hostPorts: {},
      },
    ],
  });

  assertEquals(
    (await runAce({ args: ['run', 'shell', '--', '-x', 'y'], cwd: project, runner: stack.runner }))
      .code,
    0,
  );

  assertEquals(composeTail(lifecycle(stack.requests).at(-1)?.argv ?? []), [
    'exec',
    '-T',
    'web',
    'bin/shell.sh',
    '-x',
    'y',
  ]);
});

Deno.test(
  "a script that does not exist is the container's error, reported with the exit code",
  async () => {
    const { project } = await fixture();

    const stack = fakeStack({
      runOutcome: { exitCode: 127, stderr: 'sh: bin/test.sh: not found' },
    });

    const { code, stdout } = await runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    const parsed = envelope(stdout) as ReturnType<typeof envelope> & {
      report: Record<string, unknown>;
    };

    assertEquals(code, 5);
    assertEquals(parsed.result.errors, [{ id: 'task_failed' }]);
    assertEquals(parsed.report.childExitCode, 127);
  },
);

Deno.test('a script task can be a startup task', async () => {
  const { project } = await fixture([tasks, 'startup: { tasks: [test] }']);
  const stack = fakeStack();

  const { code, stdout } = await runAce({
    args: ['up', '--json'],
    cwd: project,
    runner: stack.runner,
  });

  assertEquals(code, 0, stdout);
  assertEquals(runTail(stack), [['web', 'bin/test.sh']]);
});

Deno.test('the action listing shows the script of a script task', async () => {
  const { project } = await fixture();

  const { stdout } = await runAce({
    args: ['run', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(stdout).result.data, [
    { name: 'bare', mode: 'run', interactive: false, script: 'test.sh' },
    { name: 'dotted', mode: 'run', interactive: false, script: './bin/test.sh' },
    { name: 'locked', mode: 'run', interactive: false, script: 'bin/test.sh' },
    { name: 'plain', mode: 'run', interactive: false },
    { name: 'shell', mode: 'exec', interactive: false, script: 'bin/shell.sh' },
    { name: 'test', mode: 'run', interactive: false, script: 'bin/test.sh' },
  ]);
});

// ── the manifest ──────────────────────────────────────────────────────────

const manifest = (task: Record<string, unknown>) =>
  ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    tasks: { check: { service: 'web', ...task } },
  });

Deno.test('forwardArgs defaults to append for a script and to none for argv', () => {
  assertEquals(manifest({ script: 'bin/t.sh' }).tasks.check.forwardArgs, 'append');
  assertEquals(
    manifest({ script: 'bin/t.sh', forwardArgs: 'none' }).tasks.check.forwardArgs,
    'none',
  );

  assertEquals(manifest({ argv: ['x'] }).tasks.check.forwardArgs, 'none');
  assertEquals(manifest({ argv: ['x'], forwardArgs: 'append' }).tasks.check.forwardArgs, 'append');
});

Deno.test('hostFiles needs a task that takes arguments and runs once in its own container', () => {
  const mounting = { argv: ['x'], forwardArgs: 'append', hostFiles: 'readOnly' };

  assertEquals(validateReferences(manifest(mounting)), []);
  assertEquals(validateReferences(manifest({ script: 'bin/t.sh', hostFiles: 'readWrite' })), []);
  assertEquals(manifest(mounting).tasks.check.hostFiles, 'readOnly');
  assertEquals(manifest({ argv: ['x'] }).tasks.check.hostFiles, undefined);

  for (const refused of [
    { ...mounting, mode: 'exec' },
    { ...mounting, parallel: {} },
    { argv: ['x'], hostFiles: 'readOnly' },
    { script: 'bin/t.sh', forwardArgs: 'none', hostFiles: 'readOnly' },
  ]) {
    assertEquals(
      validateReferences(manifest(refused)),
      ['task_host_files_invalid'],
      JSON.stringify(refused),
    );
  }
});

Deno.test('a task has exactly one of argv and script', () => {
  assertEquals(validateReferences(manifest({ argv: ['x'], script: 'bin/t.sh' })), [
    'task_command_invalid',
  ]);

  assertEquals(validateReferences(manifest({})), ['task_command_invalid']);
  assertEquals(validateReferences(manifest({ script: 'bin/t.sh' })), []);
  assertEquals(validateReferences(manifest({ argv: ['x'] })), []);
});

Deno.test('a script is a relative path without .. segments', () => {
  for (const script of ['/abs/t.sh', 'bin/../t.sh', '../t.sh', 'bin/..', '..']) {
    assertEquals(validateReferences(manifest({ script })), ['task_command_invalid'], script);
  }

  for (const script of ['t.sh', './t.sh', 'bin/t.sh', 'bin/..t.sh', 'a.b/t.sh']) {
    assertEquals(validateReferences(manifest({ script })), [], script);
  }
});

Deno.test('targetedArgv does not go with a script', () => {
  assertEquals(validateReferences(manifest({ script: 'bin/t.sh', targetedArgv: ['x'] })), [
    'task_command_invalid',
  ]);
});

Deno.test(
  'a bad task command is refused when the project loads, with a plain message',
  async () => {
    const { project } = await fixture([
      'tasks: { check: { service: web, argv: [x], script: bin/t.sh } }',
    ]);

    const { code, stdout } = await runAce({
      args: ['run'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 2);
    assertEquals(
      stdout,
      'task_command_invalid: A task needs exactly one of argv or script; a script is a relative path without .. that goes with no targetedArgv.\n',
    );
  },
);

// ── the fixture ───────────────────────────────────────────────────────────

Deno.test(
  'the deno-monorepo fixture declares a script task and its script is committed',
  async () => {
    const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures', 'deno-monorepo');
    const loaded = await resultOf(() => Load.execute({ manifestFile: join(root, 'ace.yaml') }));

    assertEquals(loaded.success && loaded.data.manifest.tasks['script-marker'], {
      service: 'test',
      mode: 'run',
      interactive: false,
      requires: [],
      dependsOn: [],
      script: 'bin/marker.sh',
      forwardArgs: 'append',
      environmentFiles: [],
      environment: {},
      timeoutSeconds: 600,
    });

    assertEquals(
      await Deno.readTextFile(join(root, 'bin', 'marker.sh')),
      '#!/bin/sh\nprintf \'%s\\n\' "script-marker:$*"\n',
    );

    // Committed executable (git mode 100755), so the script runs without a `sh` prefix.
    assertEquals(
      ((await Deno.stat(join(root, 'bin', 'marker.sh'))).mode ?? 0).toString(8).slice(-3),
      '755',
    );
  },
);

Deno.test('the image-only fixture has no script task and no bind mount', async () => {
  const root = join(dirname(dirname(fromFileUrl(import.meta.url))), 'fixtures', 'image-only');
  const loaded = await resultOf(() => Load.execute({ manifestFile: join(root, 'ace.yaml') }));

  assertEquals(
    loaded.success && Object.values(loaded.data.manifest.tasks).some((task) => task.script),
    false,
  );

  assertEquals(await Deno.stat(join(root, 'bin')).catch(() => null), null);
});
