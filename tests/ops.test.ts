import { assert, assertEquals, assertFalse, assertStringIncludes } from '@std/assert';
import { dirname, fromFileUrl, join } from '@std/path';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import {
  createProject,
  envelope,
  git,
  listTree,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { cleanTest } from './helpers/fixtureProcesses.ts';

const sentinel = 'sentinel-value-must-stay-hidden';

const delay = (ms: number) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

// Listing, planning and help start nothing: not Docker, not Git, not the script.
const noProcess: ProcessRunner = {
  run: () => {
    throw new Error('this command must start no process');
  },
};

type Output = { stdout: string; stderr: string };

function captureRunner() {
  const output: Output = { stdout: '', stderr: '' };
  const decoder = new TextDecoder();

  return {
    output,
    runner: createProcessRunner({
      sink: {
        write: (bytes, source) => {
          output[source] += decoder.decode(bytes);

          return Promise.resolve();
        },
      },
    }),
  };
}

const runner = createProcessRunner({ sink: { write: () => Promise.resolve() } });

const manifest = [
  'deploy:',
  '  homelab:',
  '    script: scripts/deploy.sh',
  '    status: scripts/status.sh',
  '    environmentFiles: [.env.deploy]',
  '    ops:',
  '      backup: { script: scripts/ops/backup.sh, timeoutSeconds: 3600 }',
  '      logs: { script: scripts/ops/logs.sh, readOnly: true }',
  '      disk: { argv: [sh, -c, "echo disk \\"$@\\"", disk], summary: Show disk use., readOnly: true }',
  '      bare: { argv: [sh, -c, "echo bare"], readOnly: true }',
  '      fails: { script: scripts/ops/fails.sh, readOnly: true }',
  '      slow: { script: scripts/ops/slow.sh, readOnly: true, timeoutSeconds: 1 }',
  '      absent: { script: scripts/ops/absent.sh }',
  '      plain: { script: scripts/ops/plain.txt }',
  '      nohelp: { script: scripts/ops/nohelp.sh, readOnly: true }',
  '  staging: { script: scripts/deploy.sh }',
  '  needs:',
  '    script: scripts/deploy.sh',
  '    environmentFiles: [.env.absent]',
  '    ops:',
  '      backup: { script: scripts/ops/backup.sh }',
  '      absent: { script: scripts/ops/absent.sh }',
];

async function executable(path: string, text: string, mode = 0o755): Promise<void> {
  await Deno.writeTextFile(path, `${text}\n`);
  await Deno.chmod(path, mode);
}

async function opsProject(name: string, extra = manifest) {
  const { base, project } = await createProject(name, extra);
  const scripts = join(project, 'scripts');
  const mark = join(base, 'ran');

  await Deno.mkdir(join(scripts, 'ops'), { recursive: true });
  await Deno.writeTextFile(join(project, '.env.deploy'), `DEPLOY_SECRET=${sentinel}\n`);

  await executable(
    join(scripts, 'deploy.sh'),
    `#!/bin/sh\n# ace: Deploy to the server.\n#\n# Usage: ace deploy homelab <ref>\ntouch ${mark}`,
  );

  await executable(
    join(scripts, 'status.sh'),
    `#!/bin/sh\n# ace: Show what runs now.\ntouch ${mark}`,
  );

  await executable(
    join(scripts, 'ops', 'backup.sh'),
    [
      '#!/bin/sh',
      '# ace: Back up the database.',
      '#',
      '# Usage: ace ops homelab backup -- [--full]',
      `echo "$(basename "$0") $*" >> ${mark}`,
      'echo "task=$ACE_OPS_TASK env=$ACE_DEPLOY_ENV root=$ACE_PROJECT_ROOT cwd=$(pwd) args=$*"',
      'echo "length=$(printf %s "$DEPLOY_SECRET" | wc -c | tr -d " ")"',
      'echo "to stderr" >&2',
    ].join('\n'),
  );

  await executable(
    join(scripts, 'ops', 'logs.sh'),
    '#!/bin/sh\n# ace: Show the logs.\necho "logs for $ACE_DEPLOY_ENV"',
  );

  await executable(
    join(scripts, 'ops', 'fails.sh'),
    '#!/bin/sh\n# ace: Fails.\necho failing\nexit 7',
  );

  await executable(join(scripts, 'ops', 'nohelp.sh'), '#!/bin/sh\necho no help here');

  await executable(
    join(scripts, 'ops', 'slow.sh'),
    `#!/bin/sh\n# ace: Slow.\necho "$$" > ${mark}\nsleep 30 &\necho "$!" >> ${mark}\nwait`,
  );

  await executable(join(scripts, 'ops', 'plain.txt'), '#!/bin/sh\n# ace: Not executable.', 0o644);

  return { base, project, mark };
}

const ace = (project: string, args: string[], given: ProcessRunner = runner) =>
  runAce({ args, cwd: project, runner: given });

const errorsOf = (stdout: string) => envelope(stdout).result.errors;

const dataOf = <T = Record<string, unknown>>(stdout: string) => envelope(stdout).result.data as T;

const ran = (mark: string): Promise<string> => Deno.readTextFile(mark).catch(() => '');

async function alive(file: string): Promise<string[]> {
  let living = (await Deno.readTextFile(file)).trim().split('\n');

  for (let attempt = 0; attempt < 20 && living.length; attempt += 1) {
    await delay(100);

    const probes = await Promise.all(
      living.map((pid) =>
        new Deno.Command('/bin/sh', { args: ['-c', 'kill -0 "$0" 2>/dev/null', pid] }).output(),
      ),
    );

    living = living.filter((_, index) => probes[index].success);
  }

  return living;
}

async function waitForText(file: string): Promise<string> {
  const deadline = Date.now() + 60000;
  let text = '';

  while (Date.now() < deadline && !text.trim()) {
    await delay(20);
    text = await Deno.readTextFile(file).catch(() => '');
  }

  assert(text.trim(), `nothing was written to ${file}`);

  return text.trim();
}

async function mkfifo(path: string): Promise<void> {
  const { success } = await new Deno.Command('/bin/sh', {
    args: ['-c', 'mkfifo "$0"', path],
  }).output();

  assertEquals(success, true);
}

function spawnAce(cwd: string, args: string[]) {
  const source = dirname(dirname(fromFileUrl(import.meta.url)));

  return new Deno.Command(Deno.execPath(), {
    args: [
      'run',
      '--no-prompt',
      '--allow-all',
      '--config',
      join(source, 'deno.json'),
      join(source, 'src', 'cli.ts'),
      ...args,
    ],
    cwd,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn();
}

// ── the manifest ──────────────────────────────────────────────────────────

function opsErrors(ops: unknown, environment: Record<string, unknown> = { script: 'd.sh' }) {
  const parsed = ManifestSchema.safeParse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    deploy: { homelab: { ...environment, ops } },
  });

  return parsed.success ? validateReferences(parsed.data) : ['schema'];
}

function parsedTask(task: unknown) {
  return ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    deploy: { homelab: { script: 'd.sh', ops: { task } } },
  }).deploy.homelab.ops.task;
}

cleanTest('a task defaults to not read-only and 600 seconds', () => {
  assertEquals(parsedTask({ script: 'a.sh' }), {
    script: 'a.sh',
    readOnly: false,
    timeoutSeconds: 600,
  });
});

cleanTest('an environment without ops has none', () => {
  const { deploy } = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['web'] },
    deploy: { homelab: { script: 'd.sh' } },
  });

  assertEquals(deploy.homelab.ops, {});
});

cleanTest('a task takes exactly one of script and argv', () => {
  assertEquals(opsErrors({ a: {} }), ['ops_command_invalid']);
  assertEquals(opsErrors({ a: { script: 'a.sh', argv: ['a'] } }), ['ops_command_invalid']);
  assertEquals(opsErrors({ a: { script: '' } }), ['ops_command_invalid']);
  assertEquals(opsErrors({ a: { script: '/etc/a.sh' } }), ['ops_command_invalid']);
  assertEquals(opsErrors({ a: { script: '../a.sh' } }), ['ops_command_invalid']);
  assertEquals(opsErrors({ a: { argv: [] } }), ['schema']);
  assertEquals(opsErrors({ a: { script: 'a.sh' } }), []);
  assertEquals(opsErrors({ a: { argv: ['a'] } }), []);
});

cleanTest('a summary belongs to an argv task, on one line', () => {
  assertEquals(opsErrors({ a: { argv: ['a'], summary: 'One line.' } }), []);
  assertEquals(opsErrors({ a: { script: 'a.sh', summary: 'One line.' } }), ['ops_summary_invalid']);
  assertEquals(opsErrors({ a: { argv: ['a'], summary: 'Two\nlines.' } }), ['ops_summary_invalid']);
  assertEquals(opsErrors({ a: { argv: ['a'], summary: '  ' } }), ['ops_summary_invalid']);
  assertEquals(opsErrors({ a: { argv: ['a'], summary: '\u0007\u0001' } }), ['ops_summary_invalid']);
  assertEquals(opsErrors({ a: { argv: ['a'], summary: ' \u009b\t' } }), ['ops_summary_invalid']);
});

cleanTest('a timeout is a positive whole number up to a day', () => {
  assertEquals(opsErrors({ a: { script: 'a.sh', timeoutSeconds: 86400 } }), []);

  for (const timeoutSeconds of [0, -1, 1.5, 86401, '60']) {
    assertEquals(
      opsErrors({ a: { script: 'a.sh', timeoutSeconds } }),
      ['schema'],
      `${timeoutSeconds}`,
    );
  }
});

cleanTest('task names follow the task-name pattern', () => {
  for (const name of ['backup', 'db:backup', 'a-b1']) {
    assertEquals(opsErrors({ [name]: { script: 'a.sh' } }), [], name);
  }

  for (const name of ['Backup', '1backup', 'back_up', 'a b', '', 'x'.repeat(65)]) {
    assertEquals(opsErrors({ [name]: { script: 'a.sh' } }), ['schema'], name);
  }
});

cleanTest('a task has no fields of its own beyond the design', () => {
  assertEquals(opsErrors({ a: { script: 'a.sh', environmentFiles: ['.env'] } }), ['schema']);
});

cleanTest('ops does not lift what a deploy environment requires', () => {
  assertEquals(opsErrors({ a: { script: 'a.sh' } }, {}), ['deploy_command_invalid']);
});

cleanTest('a bad task is refused when the manifest loads', async () => {
  const { project } = await createProject('ops-invalid', [
    'deploy:',
    '  homelab:',
    '    script: d.sh',
    '    ops: { backup: { script: a.sh, argv: [a] } }',
  ]);

  const { code, stdout } = await ace(project, ['ops', '--json'], noProcess);

  assertEquals(code, 2);
  assertEquals(errorsOf(stdout), [{ id: 'ops_command_invalid' }]);
});

// ── listings ──────────────────────────────────────────────────────────────

const homelabTasks = [
  { name: 'absent', readOnly: false, summary: null },
  { name: 'backup', readOnly: false, summary: 'Back up the database.' },
  { name: 'bare', readOnly: true, summary: null },
  { name: 'disk', readOnly: true, summary: 'Show disk use.' },
  { name: 'fails', readOnly: true, summary: 'Fails.' },
  { name: 'logs', readOnly: true, summary: 'Show the logs.' },
  { name: 'nohelp', readOnly: true, summary: null },
  { name: 'plain', readOnly: false, summary: 'Not executable.' },
  { name: 'slow', readOnly: true, summary: 'Slow.' },
];

cleanTest('ace ops lists every environment with its tasks', async () => {
  const { project } = await opsProject('ops-list');
  const { code, stdout } = await ace(project, ['ops', '--json'], noProcess);

  assertEquals(code, 0);
  assertEquals(envelope(stdout).operation, 'Ops.List');

  assertEquals(dataOf(stdout), {
    environments: [
      { name: 'homelab', tasks: homelabTasks },
      {
        name: 'needs',
        tasks: [
          { name: 'absent', readOnly: false, summary: null },
          { name: 'backup', readOnly: false, summary: 'Back up the database.' },
        ],
      },
      { name: 'staging', tasks: [] },
    ],
  });
});

cleanTest('ace ops <env> lists that environment', async () => {
  const { project } = await opsProject('ops-list-one');
  const { code, stdout } = await ace(project, ['ops', 'homelab', '--json'], noProcess);

  assertEquals(code, 0);
  assertEquals(dataOf(stdout), { environments: [{ name: 'homelab', tasks: homelabTasks }] });
});

cleanTest('a listing shows name, read-only marker and summary', async () => {
  const { project } = await opsProject('ops-list-human');
  const { code, stdout } = await ace(project, ['ops', 'homelab'], noProcess);

  assertEquals(code, 0);

  assertEquals(stdout.split('\n'), [
    'homelab',
    '  absent',
    '  backup             Back up the database.',
    '  bare    read-only',
    '  disk    read-only  Show disk use.',
    '  fails   read-only  Fails.',
    '  logs    read-only  Show the logs.',
    '  nohelp  read-only',
    '  plain              Not executable.',
    '  slow    read-only  Slow.',
    '',
  ]);
});

cleanTest('an environment without tasks says so', async () => {
  const { project } = await opsProject('ops-list-empty');
  const { stdout } = await ace(project, ['ops', 'staging'], noProcess);

  assertEquals(stdout, 'staging\n  no ops tasks\n');
});

cleanTest('listings need no env files, no Docker and no Git', async () => {
  const { project } = await opsProject('ops-list-no-files');

  await Deno.remove(join(project, '.env.deploy'));

  assertEquals((await ace(project, ['ops'], noProcess)).code, 0);
  assertEquals((await ace(project, ['ops', 'homelab'], noProcess)).code, 0);
});

cleanTest('an unknown environment or task is refused by own key', async () => {
  const { project, mark } = await opsProject('ops-unknown');

  for (const args of [
    ['ops', 'nowhere', '--json'],
    ['ops', 'constructor', '--json'],
    ['ops', 'nowhere', 'backup', '--json'],
    ['plan', 'ops', 'nowhere', 'backup', '--json'],
    ['help', 'ops', 'nowhere', 'backup', '--json'],
  ]) {
    const { code, stdout } = await ace(project, args, noProcess);

    assertEquals(code, 2, args.join(' '));
    assertEquals(errorsOf(stdout), [{ id: 'ops_environment_unknown' }], args.join(' '));
  }

  for (const args of [
    ['ops', 'homelab', 'nothing', '--json'],
    ['ops', 'homelab', 'constructor', '--json'],
    ['plan', 'ops', 'homelab', 'nothing', '--json'],
    ['help', 'ops', 'homelab', 'nothing', '--json'],
  ]) {
    const { code, stdout } = await ace(project, args, noProcess);

    assertEquals(code, 2, args.join(' '));
    assertEquals(errorsOf(stdout), [{ id: 'ops_task_unknown' }], args.join(' '));
  }

  assertEquals(await ran(mark), '');
});

cleanTest('ops takes what its commands take and nothing else', async () => {
  const { project } = await opsProject('ops-arguments');

  for (const args of [
    ['ops', 'homelab', 'logs', 'extra'],
    ['ops', 'homelab', '--', 'args'],
    ['ops', '--', 'args'],
    ['ops', 'homelab', 'logs', '--dry-run'],
    ['ops', 'homelab', 'logs', '-w', 'other'],
    ['plan', 'ops', 'homelab'],
    ['plan', 'ops', 'homelab', 'logs', 'extra'],
    ['help', 'ops', 'homelab', 'logs', '--', 'args'],
  ]) {
    const { code, stdout } = await ace(project, ['--json', ...args], noProcess);

    assertEquals(code, 2, args.join(' '));
    assertEquals(errorsOf(stdout), [{ id: 'arguments_invalid' }], args.join(' '));
  }
});

// ── the plan ──────────────────────────────────────────────────────────────

cleanTest('ace plan ops shows what would run and runs nothing', async () => {
  const { project, mark } = await opsProject('ops-plan');

  const { code, stdout } = await ace(
    project,
    ['plan', 'ops', 'homelab', 'backup', '--json', '--', '--full', 'a b'],
    noProcess,
  );

  assertEquals(code, 0);
  assertEquals(envelope(stdout).operation, 'Ops.Plan');

  assertEquals(dataOf(stdout), {
    environment: 'homelab',
    task: 'backup',
    script: 'scripts/ops/backup.sh',
    command: ['scripts/ops/backup.sh', '--full', 'a b'],
    summary: 'Back up the database.',
    readOnly: false,
    environmentFiles: ['.env.deploy'],
    environmentVariables: ['DEPLOY_SECRET'],
    timeoutSeconds: 3600,
    asks: false,
    wouldRefuse: { id: 'ops_confirmation_required' },
    ready: false,
  });

  assertEquals(await ran(mark), '');
});

cleanTest('a plan shows when the question would not be asked', async () => {
  const { project } = await opsProject('ops-plan-asks');

  const asks = async (...args: string[]) =>
    dataOf((await ace(project, ['plan', 'ops', 'homelab', ...args, '--json'], noProcess)).stdout)
      .asks;

  // These run on no terminal, and --json has none to ask on either.
  assertEquals(await asks('backup'), false);
  assertEquals(await asks('backup', '--yes'), false);
  assertEquals(await asks('logs'), false);
});

cleanTest('a plan says a run would be refused where nobody can answer, and exits 0', async () => {
  const { project } = await opsProject('ops-plan-would-refuse');
  const args = ['plan', 'ops', 'homelab', 'backup'];

  const json = await ace(project, [...args, '--json'], noProcess);
  const data = dataOf(json.stdout);

  assertEquals(json.code, 0);
  assertEquals(data.wouldRefuse, { id: 'ops_confirmation_required' });
  assertEquals(data.asks, false);
  assertEquals(data.ready, false);

  const confirmed = dataOf((await ace(project, [...args, '--yes', '--json'], noProcess)).stdout);

  assertEquals(confirmed.wouldRefuse, null);
  assertEquals(confirmed.ready, true);

  const readOnly = await ace(project, ['plan', 'ops', 'homelab', 'logs', '--json'], noProcess);

  assertEquals(dataOf(readOnly.stdout).wouldRefuse, null);
  assertEquals(dataOf(readOnly.stdout).ready, true);
});

cleanTest('a plan reads like the other plans', async () => {
  const { project } = await opsProject('ops-plan-human');
  const { stdout } = await ace(project, ['plan', 'ops', 'homelab', 'backup'], noProcess);

  assertEquals(stdout.split('\n'), [
    'ace ops homelab backup would run: scripts/ops/backup.sh',
    '  summary    Back up the database.',
    '  read-only  no',
    '  files      .env.deploy',
    '  variables  DEPLOY_SECRET',
    '  timeout    3600s',
    '  confirm    would be refused: ops_confirmation_required, pass --yes',
    '',
  ]);
});

for (const [name, mode] of [
  ['no execute bit for its owner', 0o601],
  ['no read bit for its owner', 0o111],
] as const) {
  cleanTest(`a script with ${name} is refused before the question`, async () => {
    const { project, mark } = await opsProject(`ops-mode-${mode.toString(8)}`);
    const script = join(project, 'scripts', 'ops', 'backup.sh');

    await Deno.chmod(script, mode);

    const planned = await ace(project, ['plan', 'ops', 'homelab', 'backup', '--json'], noProcess);

    assertEquals(errorsOf(planned.stdout), [
      { id: 'ops_script_not_executable', script: 'scripts/ops/backup.sh' },
    ]);

    const run = await ace(project, ['ops', 'homelab', 'backup', '--json']);

    assertEquals(errorsOf(run.stdout), [
      { id: 'ops_script_not_executable', script: 'scripts/ops/backup.sh' },
    ]);

    await Deno.chmod(script, 0o755);
    assertEquals(await ran(mark), '');
  });
}

for (const [name, make] of [
  ['FIFO', (path: string) => mkfifo(path)],
  ['folder', (path: string) => Deno.mkdir(path)],
] as const) {
  cleanTest(`a ${name} at the script path is no regular file and is never opened`, async () => {
    const { project } = await opsProject(`ops-script-${name}`);
    const script = join(project, 'scripts', 'ops', 'backup.sh');

    await Deno.remove(script);
    await make(script);

    const child = spawnAce(project, ['plan', 'ops', 'homelab', 'backup']);
    const stall = setTimeout(() => child.kill('SIGKILL'), 20000);
    const { stdout } = await child.output();

    clearTimeout(stall);
    assertStringIncludes(
      new TextDecoder().decode(stdout),
      'ops_script_not_executable: scripts/ops/backup.sh is not a regular file.',
    );
  });
}

cleanTest('a FIFO as an environment file is refused by name and nothing waits on it', async () => {
  const { project } = await opsProject('ops-env-fifo');
  const file = join(project, '.env.deploy');

  await Deno.remove(file);
  await mkfifo(file);

  const child = spawnAce(project, ['plan', 'ops', 'homelab', 'logs']);
  const stall = setTimeout(() => child.kill('SIGKILL'), 20000);
  const { stdout, code } = await child.output();

  clearTimeout(stall);
  assertEquals(code, 3);
  assertStringIncludes(
    new TextDecoder().decode(stdout),
    'ops_environment_file_unreadable: .env.deploy',
  );
});

cleanTest('a plan that would be refused shows the plan and every reason', async () => {
  const { project } = await opsProject('ops-plan-refused');
  const args = ['plan', 'ops', 'needs', 'absent'];
  const json = await ace(project, [...args, '--json'], noProcess);

  assertEquals(json.code, 3);

  assertEquals(errorsOf(json.stdout), [
    { id: 'ops_script_missing', script: 'scripts/ops/absent.sh' },
    { id: 'ops_environment_file_missing', file: '.env.absent' },
  ]);

  const human = await ace(project, args, noProcess);

  assertStringIncludes(human.stdout, 'ace ops needs absent would run: scripts/ops/absent.sh');
  assertStringIncludes(human.stdout, 'ops_script_missing: scripts/ops/absent.sh does not exist');
  assertStringIncludes(human.stdout, 'ops_environment_file_missing: .env.absent does not exist');
});

// ── running ───────────────────────────────────────────────────────────────

cleanTest('a task runs from the checkout with its environment', async () => {
  const { project, mark } = await opsProject('ops-run');
  const { output, runner: capturing } = captureRunner();

  const { code, stdout } = await ace(project, ['ops', 'homelab', 'backup', '--yes'], capturing);

  assertEquals([code, stdout], [0, '']);
  assertEquals(await ran(mark), 'backup.sh \n');

  assertEquals(output, {
    stdout: [
      `task=backup env=homelab root=${project} cwd=${project} args=`,
      `length=${sentinel.length}`,
      '',
    ].join('\n'),
    stderr: 'to stderr\n',
  });
});

cleanTest('arguments after -- reach the script as they are', async () => {
  const { project, mark } = await opsProject('ops-forward');

  const { code } = await ace(
    project,
    ['ops', 'homelab', 'backup', '--yes', '--', '--dry-run', 'two words', '$HOME'],
    runner,
  );

  assertEquals(code, 0);
  assertEquals(await ran(mark), 'backup.sh --dry-run two words $HOME\n');
});

cleanTest('an argv task runs and takes arguments', async () => {
  const { project } = await opsProject('ops-argv');
  const { output, runner: capturing } = captureRunner();

  const { code } = await ace(project, ['ops', 'homelab', 'disk', '--', '--all'], capturing);

  assertEquals(code, 0);
  assertEquals(output.stdout, 'disk --all\n');
});

cleanTest('--json keeps the script off stdout', async () => {
  const { project } = await opsProject('ops-json');
  const { output, runner: capturing } = captureRunner();

  const { code, stdout } = await ace(project, ['ops', 'homelab', 'logs', '--json'], capturing);

  assertEquals(code, 0);
  assertEquals(envelope(stdout).operation, 'Ops.Run');
  assertEquals(dataOf(stdout), { environment: 'homelab', task: 'logs', exitCode: 0 });
  assertEquals(output.stdout, 'logs for homelab\n');
});

cleanTest('--json puts the exit code of a task that succeeded in the report', async () => {
  const { project } = await opsProject('ops-json-report');

  const { code, stdout } = await ace(project, ['ops', 'homelab', 'logs', '--json']);

  const { report } = JSON.parse(stdout) as { report: Record<string, unknown> };

  assertEquals(code, 0);
  assertEquals(report.childExitCode, 0);
  assertEquals(Object.keys(report), ['childExitCode']);
  assertEquals(Object.keys(dataOf(stdout)), ['environment', 'task', 'exitCode']);
  assertEquals(dataOf(stdout), { environment: 'homelab', task: 'logs', exitCode: 0 });
});

cleanTest('a failing task exits non-zero with its own identifier', async () => {
  const { project } = await opsProject('ops-fails');
  const json = await ace(project, ['ops', 'homelab', 'fails', '--json']);

  assertEquals(json.code, 5);
  assertEquals(errorsOf(json.stdout), [{ id: 'ops_failed' }]);

  const human = await ace(project, ['ops', 'homelab', 'fails']);

  assertStringIncludes(human.stdout, 'ops_failed');
  assertStringIncludes(human.stdout, 'Exited with code 7.');
});

cleanTest('a timeout ends the script and its children', async () => {
  const { project, mark } = await opsProject('ops-timeout');
  const started = Date.now();
  const { code, stdout } = await ace(project, ['ops', 'homelab', 'slow', '--json']);

  assertEquals(code, 124);
  assertEquals(errorsOf(stdout), [{ id: 'operation_timeout' }]);
  assertEquals((await waitForText(mark)).split('\n').length, 2);
  assertEquals(await alive(mark), []);

  // Well short of the child's own 30 seconds: Ace ended it, it did not run out.
  assert(Date.now() - started < 15000);
});

cleanTest('a cancel ends the script and its children', async () => {
  const { project, mark } = await opsProject('ops-cancel');
  const controller = new AbortController();

  const running = runAce({
    args: ['ops', 'homelab', 'slow', '--json'],
    cwd: project,
    runner,
    signal: controller.signal,
  });

  await waitForText(mark);
  await delay(100);
  controller.abort();

  const { code, stdout } = await running;

  assertEquals(code, 130);
  assertEquals(errorsOf(stdout), [{ id: 'operation_cancelled' }]);
  assertEquals(await alive(mark), []);
});

cleanTest('a failing task ends the children it left running', async () => {
  const { base, project, mark } = await opsProject('ops-fails-children');
  const cleaned = join(base, 'cleaned');

  await executable(
    join(project, 'scripts', 'ops', 'fails.sh'),
    [
      '#!/bin/sh',
      `sleep 30 </dev/null >/dev/null 2>&1 &`,
      `echo "$!" > ${mark}`,
      `sh -c 'trap "touch ${cleaned}; exit 0" TERM; echo "$$" >> ${mark}; turns=0; while [ "$turns" -lt 600 ]; do sleep 0.05; turns=$((turns + 1)); done' </dev/null >/dev/null 2>&1 &`,
      'turns=0',
      `until [ "$(wc -l < ${mark})" -ge 2 ] || [ "$turns" -ge 500 ]; do`,
      '  sleep 0.01',
      '  turns=$((turns + 1))',
      'done',
      'exit 4',
    ].join('\n'),
  );

  const { code, stdout } = await ace(project, ['ops', 'homelab', 'fails', '--json']);

  assertEquals(code, 5);
  assertEquals(errorsOf(stdout), [{ id: 'ops_failed' }]);
  assertEquals((await waitForText(mark)).split('\n').length, 2);
  assertEquals(await alive(mark), []);

  // Asked first, with time to finish, before anything forced it.
  assertEquals((await Deno.stat(cleaned)).isFile, true);
});

cleanTest('a task that succeeds may leave a child running', async () => {
  const { project, mark } = await opsProject('ops-success-child');

  await executable(
    join(project, 'scripts', 'ops', 'logs.sh'),
    `#!/bin/sh\nsleep 30 </dev/null >/dev/null 2>&1 &\necho "$!" > ${mark}`,
  );

  assertEquals((await ace(project, ['ops', 'homelab', 'logs'])).code, 0);

  const child = await waitForText(mark);
  const living = await new Deno.Command('/bin/sh', { args: ['-c', 'kill "$0"', child] }).output();

  assertEquals(living.success, true);
});

cleanTest('a closed terminal cancels a task', async () => {
  const { project, mark } = await opsProject('ops-hangup');
  const child = spawnAce(project, ['ops', 'homelab', 'slow']);

  await waitForText(mark);
  child.kill('SIGHUP');

  const { code } = await child.output();

  assertEquals(code, 130);
  assertEquals(await alive(mark), []);
});

cleanTest('a closed output leaves the task running to its end', async () => {
  const { base, project } = await opsProject('ops-closed-output');
  const finished = join(base, 'finished');

  await executable(
    join(project, 'scripts', 'ops', 'logs.sh'),
    `#!/bin/sh\nfor i in 1 2 3 4 5; do echo "line $i"; sleep 0.1; done\ntouch ${finished}`,
  );

  const output = (bytes: Uint8Array, source: 'stdout' | 'stderr') =>
    source === 'stdout' && bytes.length ? Promise.reject(new Error('closed')) : Promise.resolve();

  const closing = createProcessRunner({ sink: { write: output } });
  const { code } = await ace(project, ['ops', 'homelab', 'logs'], closing);

  assertEquals(code, 0);
  assertEquals((await Deno.stat(finished)).isFile, true);
});

cleanTest('a missing or non-executable script is a clear refusal', async () => {
  const { project, mark } = await opsProject('ops-refused-script');

  const missing = await ace(project, ['ops', 'homelab', 'absent', '--yes'], noProcess);

  assertEquals(missing.code, 3);
  assertStringIncludes(
    missing.stdout,
    'ops_script_missing: scripts/ops/absent.sh does not exist in the checkout.',
  );

  const plain = await ace(project, ['ops', 'homelab', 'plain', '--yes'], noProcess);

  assertEquals(plain.code, 3);
  assertStringIncludes(
    plain.stdout,
    'ops_script_not_executable: scripts/ops/plain.txt is not executable.',
  );

  assertEquals(await ran(mark), '');
});

cleanTest('refusals come before the question, in their order', async () => {
  const { project } = await opsProject('ops-order');

  const errors = async (...args: string[]) =>
    errorsOf((await ace(project, ['ops', ...args, '--json'], noProcess)).stdout);

  // Nothing here can reach the question: --json refuses it last.
  assertEquals(await errors('needs', 'absent'), [
    { id: 'ops_script_missing', script: 'scripts/ops/absent.sh' },
  ]);

  assertEquals(await errors('needs', 'backup'), [
    { id: 'ops_environment_file_missing', file: '.env.absent' },
  ]);

  assertEquals(await errors('homelab', 'backup'), [{ id: 'ops_confirmation_required' }]);
});

cleanTest('the environment-file refusals of deploy apply, under their own names', async () => {
  const { project, mark } = await opsProject('ops-environment');
  const file = join(project, '.env.deploy');
  const run = () => ace(project, ['ops', 'homelab', 'logs', '--json'], noProcess);

  await Deno.writeTextFile(file, `${sentinel} with no equals sign\n`);

  const malformed = await run();

  assertEquals(errorsOf(malformed.stdout), [
    { id: 'ops_environment_file_malformed', file: '.env.deploy' },
  ]);

  assertFalse(malformed.stdout.includes(sentinel));

  await Deno.writeTextFile(file, `NUL_VALUE="a\\0b"\nDEPLOY_SECRET=${sentinel}\nLD_PRELOAD=x\n`);
  assertEquals(errorsOf((await run()).stdout), [
    { id: 'ops_environment_refused', variable: 'LD_PRELOAD' },
  ]);

  await Deno.remove(file);
  await Deno.mkdir(file);
  assertEquals(errorsOf((await run()).stdout), [
    { id: 'ops_environment_file_unreadable', file: '.env.deploy' },
  ]);

  assertEquals(await ran(mark), '');
});

// ── confirmation with no terminal ─────────────────────────────────────────

cleanTest('--json without --yes refuses a task that is not read-only', async () => {
  const { project, mark } = await opsProject('ops-json-refused');
  const { code, stdout } = await ace(project, ['ops', 'homelab', 'backup', '--json'], noProcess);

  assertEquals(code, 2);
  assertEquals(errorsOf(stdout), [{ id: 'ops_confirmation_required' }]);
  assertEquals(await ran(mark), '');
});

cleanTest('no terminal and no --yes refuses a task that is not read-only', async () => {
  const { project, mark } = await opsProject('ops-no-terminal');
  const refused = await spawnAce(project, ['ops', 'homelab', 'backup']).output();

  assertEquals(refused.code, 2);
  assertStringIncludes(new TextDecoder().decode(refused.stdout), 'ops_confirmation_required');
  assertEquals(await ran(mark), '');

  assertEquals((await spawnAce(project, ['ops', 'homelab', 'backup', '--yes']).output()).code, 0);
  assertStringIncludes(await ran(mark), 'backup.sh');
});

cleanTest('a read-only task never asks and accepts --yes', async () => {
  const { project } = await opsProject('ops-read-only');

  assertEquals((await spawnAce(project, ['ops', 'homelab', 'logs']).output()).code, 0);
  assertEquals((await ace(project, ['ops', 'homelab', 'logs', '--json'])).code, 0);
  assertEquals((await ace(project, ['ops', 'homelab', 'logs', '--yes', '--json'])).code, 0);
});

// ── workspaces and repositories ───────────────────────────────────────────

cleanTest('an environment with a repository runs from that checkout', async () => {
  const { project } = await createProject('ops-repository', [
    'repositories: { api: { path: api } }',
    'deploy:',
    '  homelab:',
    '    repository: api',
    '    script: deploy.sh',
    '    ops: { where: { script: where.sh, readOnly: true } }',
  ]);

  const repository = join(project, 'api');

  await Deno.mkdir(repository);
  await executable(join(repository, 'where.sh'), '#!/bin/sh\n# ace: Where.\npwd');

  const { output, runner: capturing } = captureRunner();
  const { code } = await ace(project, ['ops', 'homelab', 'where'], capturing);

  assertEquals(code, 0);
  assertEquals(output.stdout, `${repository}\n`);

  const listed = await ace(project, ['ops', 'homelab', '--json'], noProcess);

  assertEquals(
    dataOf<{ environments: { tasks: unknown[] }[] }>(listed.stdout).environments[0].tasks,
    [{ name: 'where', readOnly: true, summary: 'Where.' }],
  );
});

cleanTest(
  'from a named workspace ops stay on the primary checkout, help on the current',
  async () => {
    const { project } = await opsProject('ops-workspace', manifest);

    await Deno.writeTextFile(join(project, '.gitignore'), '.env.deploy\n');
    await git(project, 'init', '-q', '-b', 'main');
    await git(project, 'add', '.');
    await git(project, 'commit', '-q', '-m', 'one');

    const stack = fakeStack();

    const created = await ace(
      project,
      ['workspace', 'create', 'other', '--json'],
      withRealGit(stack.runner),
    );

    assertEquals(created.code, 0, created.stdout);

    const folder = String(dataOf(created.stdout).workspaceRoot);

    await Deno.mkdir(join(folder, 'scripts', 'ops'), { recursive: true });

    await executable(
      join(folder, 'scripts', 'ops', 'logs.sh'),
      '#!/bin/sh\n# ace: Changed in the workspace.\necho from workspace',
    );

    const { output, runner: capturing } = captureRunner();

    assertEquals((await ace(folder, ['ops', 'homelab', 'logs'], capturing)).code, 0);
    assertEquals(output.stdout, 'logs for homelab\n');

    const listed = await ace(folder, ['ops', 'homelab', '--json'], noProcess);

    assertStringIncludes(listed.stdout, '"Show the logs."');

    const planned = await ace(folder, ['plan', 'ops', 'homelab', 'logs', '--json'], noProcess);

    assertEquals(dataOf(planned.stdout).summary, 'Show the logs.');

    const help = await ace(folder, ['help', 'ops', 'homelab', 'logs'], noProcess);

    assertEquals(help.stdout, 'Changed in the workspace.\n');
  },
);

// ── nothing recorded, nothing printed ─────────────────────────────────────

cleanTest('ops writes no record, no tag and no push', async () => {
  const { base, project, mark } = await opsProject('ops-no-record');
  const origin = join(base, 'origin.git');
  const pushed = join(base, 'pushed');
  const state = join(base, 'state');

  await Deno.writeTextFile(join(project, '.gitignore'), '.env.deploy\n');
  await git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'remote', 'add', 'origin', origin);
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'one');
  await git(project, 'push', '-q', 'origin', 'main');

  await executable(join(project, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${pushed}`);
  await Deno.mkdir(state);

  const remoteBefore = await git(project, 'ls-remote', 'origin');
  const treeBefore = (await listTree(project)).filter((path) => !path.includes('.git/'));
  const previous = Deno.env.get('XDG_STATE_HOME');

  Deno.env.set('XDG_STATE_HOME', state);

  try {
    for (const args of [
      ['ops'],
      ['ops', 'homelab'],
      ['ops', 'homelab', 'backup', '--yes'],
      ['ops', 'homelab', 'logs'],
      ['ops', 'homelab', 'fails'],
      ['plan', 'ops', 'homelab', 'backup'],
      ['help', 'ops', 'homelab', 'backup'],
    ]) {
      await ace(project, args);
    }
  } finally {
    if (previous === undefined) {
      Deno.env.delete('XDG_STATE_HOME');
    } else {
      Deno.env.set('XDG_STATE_HOME', previous);
    }
  }

  assertStringIncludes(await ran(mark), 'backup.sh');
  assertEquals(await listTree(state), []);
  assertEquals(await git(project, 'ls-remote', 'origin'), remoteBefore);
  assertEquals(await git(project, 'tag'), '');
  assertEquals(await git(project, 'status', '--porcelain'), '');
  assertEquals(
    (await listTree(project)).filter((path) => !path.includes('.git/')),
    treeBefore,
  );

  assertEquals(await ran(pushed), '');
});

cleanTest('no output of Ace holds a value from an environment file', async () => {
  const { project } = await opsProject('ops-sentinel');
  const events: string[] = [];

  const all = async (args: string[]) => {
    const { output, runner: capturing } = captureRunner();
    const { stdout, stderr } = await ace(project, args, capturing);

    events.push(stdout, stderr, output.stdout, output.stderr);
  };

  for (const args of [
    ['ops'],
    ['ops', '--json'],
    ['ops', 'homelab', '--json'],
    ['ops', 'homelab', 'backup', '--yes'],
    ['ops', 'homelab', 'backup', '--yes', '--json'],
    ['ops', 'homelab', 'fails', '--json'],
    ['plan', 'ops', 'homelab', 'backup'],
    ['plan', 'ops', 'homelab', 'backup', '--json'],
    ['help', 'ops', 'homelab', 'backup', '--json'],
    ['help', 'deploy', 'homelab', '--json'],
  ]) {
    await all(args);
  }

  assertEquals(events.length, 40);
  assertFalse(events.join('\n').includes(sentinel));
});

// ── help ──────────────────────────────────────────────────────────────────

cleanTest('ace help ops prints the header of the task', async () => {
  const { project } = await opsProject('ops-help');
  const { code, stdout } = await ace(project, ['help', 'ops', 'homelab', 'backup'], noProcess);

  assertEquals(code, 0);
  assertEquals(stdout, 'Back up the database.\n\nUsage: ace ops homelab backup -- [--full]\n');
});

cleanTest('ace help deploy prints the deploy header and the status header', async () => {
  const { project } = await opsProject('ops-help-deploy');
  const { code, stdout } = await ace(project, ['help', 'deploy', 'homelab'], noProcess);

  assertEquals(code, 0);

  assertEquals(stdout.split('\n'), [
    'scripts/deploy.sh',
    'Deploy to the server.',
    '',
    'Usage: ace deploy homelab <ref>',
    '',
    'scripts/status.sh',
    'Show what runs now.',
    '',
  ]);

  const only = await ace(project, ['help', 'deploy', 'staging'], noProcess);

  assertEquals(only.stdout, 'Deploy to the server.\n\nUsage: ace deploy homelab <ref>\n');
});

cleanTest('help with --json returns the same text', async () => {
  const { project } = await opsProject('ops-help-json');
  const ops = await ace(project, ['help', 'ops', 'homelab', 'logs', '--json'], noProcess);

  assertEquals(envelope(ops.stdout).operation, 'Ops.Help');

  assertEquals(dataOf(ops.stdout), {
    environment: 'homelab',
    task: 'logs',
    help: [{ script: 'scripts/ops/logs.sh', summary: 'Show the logs.', text: 'Show the logs.' }],
  });

  const deploy = await ace(project, ['help', 'deploy', 'homelab', '--json'], noProcess);

  assertEquals(envelope(deploy.stdout).operation, 'Deploys.Help');

  assertEquals(
    dataOf<{ help: { script: string }[] }>(deploy.stdout).help.map(({ script }) => script),
    ['scripts/deploy.sh', 'scripts/status.sh'],
  );
});

cleanTest('the argv form prints its summary', async () => {
  const { project } = await opsProject('ops-help-argv');
  const { stdout } = await ace(project, ['help', 'ops', 'homelab', 'disk'], noProcess);

  assertEquals(stdout, 'Show disk use.\n');
});

cleanTest('help says so when there is none', async () => {
  const { project } = await opsProject('ops-help-none');

  for (const [task, text] of [
    ['nohelp', 'scripts/ops/nohelp.sh has no help.'],
    ['absent', 'scripts/ops/absent.sh has no help.'],
    ['bare', 'bare has no help.'],
  ]) {
    const { code, stdout } = await ace(project, ['help', 'ops', 'homelab', task], noProcess);

    assertEquals(code, 0, task);
    assertStringIncludes(stdout, text);
  }
});

cleanTest('an environment with no script says so', async () => {
  const { project } = await createProject('ops-help-argv-deploy', [
    'deploy: { homelab: { argv: [sh, go.sh] } }',
  ]);

  const { code, stdout } = await ace(project, ['help', 'deploy', 'homelab'], noProcess);

  assertEquals(code, 0);
  assertEquals(stdout, 'homelab runs an argv command, so it has no script to read.\n');
});

cleanTest('help, listings and plans never run a script', async () => {
  const { project, mark } = await opsProject('ops-help-no-run');
  const stack = fakeStack();

  for (const args of [
    ['help', 'deploy', 'homelab'],
    ['help', 'ops', 'homelab', 'backup'],
    ['ops'],
    ['ops', 'homelab'],
    ['plan', 'ops', 'homelab', 'backup'],
  ]) {
    assertEquals((await ace(project, args, noProcess)).code, 0, args.join(' '));
  }

  assertEquals((await ace(project, ['doctor'], withRealGit(stack.runner))).code, 0);
  assertEquals(await ran(mark), '');
});

cleanTest('help needs no env files', async () => {
  const { project } = await opsProject('ops-help-no-files');

  await Deno.remove(join(project, '.env.deploy'));

  assertEquals((await ace(project, ['help', 'ops', 'homelab', 'logs'], noProcess)).code, 0);
  assertEquals((await ace(project, ['help', 'ops', 'needs', 'backup'], noProcess)).code, 0);
  assertEquals((await ace(project, ['help', 'deploy', 'needs'], noProcess)).code, 0);
});

cleanTest('ace help with no arguments is ace --help', async () => {
  const { project } = await opsProject('ops-help-general');
  const help = await ace(project, ['help'], noProcess);
  const flag = await ace(project, ['--help'], noProcess);

  assertEquals(help.stdout, flag.stdout);
  assertStringIncludes(help.stdout, 'ops [environment] [task] [-- args...]');
  assertStringIncludes(help.stdout, 'plan ops <environment> <task> [-- args...]');
  assertStringIncludes(help.stdout, 'help ops <environment> <task>');
  assertStringIncludes(help.stdout, 'help deploy <environment>');
});

// ── doctor ────────────────────────────────────────────────────────────────

cleanTest('doctor warns about missing help and stays a warning', async () => {
  const { project } = await createProject('ops-doctor', [
    'deploy:',
    '  homelab:',
    '    script: scripts/bare-deploy.sh',
    '    status: scripts/absent-status.sh',
    '    ops:',
    '      good: { script: scripts/good.sh }',
    '      bare: { script: scripts/bare.sh }',
    '      gone: { script: scripts/gone.sh }',
    '      said: { argv: [a], summary: Says what it does. }',
    '      mute: { argv: [a] }',
    '  plain: { argv: [a] }',
  ]);

  await Deno.mkdir(join(project, 'scripts'));
  await executable(join(project, 'scripts', 'bare-deploy.sh'), '#!/bin/sh\nexit 0');
  await executable(join(project, 'scripts', 'bare.sh'), '#!/bin/sh\nexit 0');
  await executable(join(project, 'scripts', 'good.sh'), '#!/bin/sh\n# ace: Good.');

  const stack = fakeStack();
  const json = await ace(project, ['doctor', '--json'], withRealGit(stack.runner));

  assertEquals(json.code, 0);

  assertEquals(dataOf<{ project: { helpWarnings: unknown[] } }>(json.stdout).project.helpWarnings, [
    {
      environment: 'homelab',
      task: null,
      script: 'scripts/bare-deploy.sh',
      problem: 'no_help',
    },
    {
      environment: 'homelab',
      task: null,
      script: 'scripts/absent-status.sh',
      problem: 'unreadable',
    },
    { environment: 'homelab', task: 'bare', script: 'scripts/bare.sh', problem: 'no_help' },
    { environment: 'homelab', task: 'gone', script: 'scripts/gone.sh', problem: 'unreadable' },
    { environment: 'homelab', task: 'mute', script: null, problem: 'no_summary' },
  ]);

  const human = await ace(project, ['doctor'], withRealGit(stack.runner));

  assertEquals(human.code, 0);
  assertStringIncludes(human.stdout, 'Warning: scripts/bare-deploy.sh has no help header');
  assertStringIncludes(human.stdout, 'Warning: scripts/gone.sh cannot be read');
  assertStringIncludes(human.stdout, 'Warning: homelab mute has no summary');
});

cleanTest('a project whose scripts all have help draws no warning', async () => {
  const { project } = await opsProject('ops-doctor-clean', [
    'deploy:',
    '  homelab:',
    '    script: scripts/deploy.sh',
    '    ops: { logs: { script: scripts/ops/logs.sh } }',
  ]);

  const stack = fakeStack();
  const { stdout } = await ace(project, ['doctor', '--json'], withRealGit(stack.runner));

  assertEquals(dataOf<{ project: { helpWarnings: unknown[] } }>(stdout).project.helpWarnings, []);
});

// ── the question is the command line's ─────────────────────────────────────

// A terminal whose person types `answer` when Ace asks; every other process runs for real.
const answering = (answer: string): ProcessRunner => ({
  run: (request) =>
    request.executable === '/bin/sh' && request.argv.at(-1)?.includes('read -r answer')
      ? Promise.resolve(outcome({ stdout: `${answer}\n` }))
      : runner.run(request),
});

const onTerminal = (project: string, args: string[], answer: string) =>
  runAce({ args, cwd: project, runner: answering(answer), inputIsTerminal: true });

cleanTest('on a terminal a task that changes things runs after a yes, once', async () => {
  const { project, mark } = await opsProject('ops-asked-yes');
  const { code, stderr } = await onTerminal(project, ['ops', 'homelab', 'backup'], 'y');

  assertEquals(code, 0);
  assertEquals(stderr.split('Run backup on homelab? [y/N] ').length, 2);
  assertEquals(await ran(mark), 'backup.sh \n');
});

cleanTest('on a terminal a no runs nothing and says so', async () => {
  const { project, mark } = await opsProject('ops-asked-no');
  const { code, stdout, stderr } = await onTerminal(project, ['ops', 'homelab', 'backup'], 'n');

  assertEquals(code, 3);
  assertEquals(stdout, 'ops_declined: Nothing ran.\n');
  assertEquals(stderr.split('Run backup on homelab? [y/N] ').length, 2);
  assertEquals(await ran(mark), '');
});

cleanTest(
  '--yes and a read-only task are not asked, and a refusal comes before the question',
  async () => {
    const { project, mark } = await opsProject('ops-asked-never');
    const told = await onTerminal(project, ['ops', 'homelab', 'backup', '--yes'], 'n');

    assertEquals(told.code, 0);
    assertEquals(told.stderr.includes('[y/N]'), false);
    assertEquals(await ran(mark), 'backup.sh \n');

    const readOnly = await onTerminal(project, ['ops', 'homelab', 'logs'], 'n');

    assertEquals(readOnly.code, 0);
    assertEquals(readOnly.stderr.includes('[y/N]'), false);

    const absent = await onTerminal(project, ['ops', 'homelab', 'absent'], 'y');

    assertEquals(absent.code, 3);
    assertEquals(absent.stderr.includes('[y/N]'), false);
    assertEquals(
      absent.stdout,
      'ops_script_missing: scripts/ops/absent.sh does not exist in the checkout. Create it, or fix ' +
        'the path in ace.yaml.\n',
    );
  },
);

// ── errors in the envelope, schema version 2 ───────────────────────────────

cleanTest('an error is an object in --json and the same words as before without it', async () => {
  const { project } = await opsProject('ops-error-objects');

  await Deno.remove(join(project, 'scripts', 'ops', 'logs.sh'));
  await Deno.mkdir(join(project, 'scripts', 'ops', 'logs.sh'));

  const cases: [string, number, Record<string, string>, string][] = [
    [
      'nothing',
      2,
      { id: 'ops_task_unknown' },
      'ops_task_unknown: The task is not declared under ops for that environment. Run ace ops ' +
        '<environment> to see them.\n',
    ],
    [
      'absent',
      3,
      { id: 'ops_script_missing', script: 'scripts/ops/absent.sh' },
      'ops_script_missing: scripts/ops/absent.sh does not exist in the checkout. Create it, or ' +
        'fix the path in ace.yaml.\n',
    ],
    [
      'logs',
      3,
      { id: 'ops_script_not_executable', script: 'scripts/ops/logs.sh', reason: 'not_regular' },
      'ops_script_not_executable: scripts/ops/logs.sh is not a regular file. Put the script ' +
        'there, or fix the path in ace.yaml.\n',
    ],
  ];

  for (const [task, code, error, words] of cases) {
    const json = await ace(project, ['ops', 'homelab', task, '--json']);
    const parsed = JSON.parse(json.stdout);

    assertEquals(parsed.schemaVersion, 2);
    assertEquals(parsed.operation, 'Ops.Run');
    assertEquals(parsed.result, { success: false, errors: [error] });

    const human = await ace(project, ['ops', 'homelab', task]);

    assertEquals(human.stdout, words);
    assertEquals([json.code, human.code], [code, code], task);
  }
});
