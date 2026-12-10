import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { parseArguments } from '@/cli/arguments.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { fakeStack } from './helpers/fakeDocker.ts';
import { createProject, envelope, runAce, testRoot } from './helpers/derivedProject.ts';

const { version } = JSON.parse(
  await Deno.readTextFile(new URL('../deno.json', import.meta.url)),
) as { version: string };

Deno.test('exec takes the command after the service without --, as Docker does', () => {
  for (const [args, command, forwarded] of [
    [
      ['exec', 'web', 'ls', '-la'],
      ['exec', 'web'],
      ['ls', '-la'],
    ],
    [
      ['-w', 'red', 'exec', 'web', 'ls', '--json'],
      ['exec', 'web'],
      ['ls', '--json'],
    ],
    [
      ['exec', 'web', '--', 'ls', '-la'],
      ['exec', 'web'],
      ['ls', '-la'],
    ],
  ]) {
    const parsed = parseArguments(args);

    assertEquals(parsed.success, true, args.join(' '));

    if (parsed.success) {
      assertEquals([parsed.data.command, parsed.data.forwarded], [command, forwarded]);
    }
  }
});

Deno.test('--format json is --json, and no other format exists', () => {
  const parsed = parseArguments(['status', '--format', 'json']);

  assertEquals(parsed.success && parsed.data.json, true);

  assertEquals(parseArguments(['status', '--format', 'yaml']), {
    success: false,
    errors: [{ id: 'arguments_invalid' }],
    problem: '--format only takes json.',
    command: ['status'],
  });
});

Deno.test('ace --version prints the version', async () => {
  const cwd = join(testRoot, 'docker-parity-version');

  await Deno.mkdir(cwd, { recursive: true });

  const plain = await runAce({ args: ['--version'], cwd, runner: createProcessRunner() });

  assertEquals([plain.code, plain.stdout], [0, `ace ${version}\n`]);

  const parsed = await runAce({
    args: ['--version', '--json'],
    cwd,
    runner: createProcessRunner(),
  });

  assertEquals(envelope(parsed.stdout).result.data, { version });
});

Deno.test('ps is status and workspace ls is workspace list', async () => {
  const { project } = await createProject('docker-parity-aliases');

  for (const [args, operation] of [
    [['ps'], 'Stacks.Status'],
    [['workspace', 'ls'], 'Workspaces.List'],
  ] as const) {
    const { code, stdout } = await runAce({
      args: [...args, '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(envelope(stdout).operation, operation);
  }
});

Deno.test('up takes -d and --detach, which change nothing: ace up is always detached', async () => {
  const { project } = await createProject('docker-parity-detach');

  for (const flag of ['-d', '--detach']) {
    const { code, stdout } = await runAce({
      args: ['up', flag, '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(envelope(stdout).operation, 'Workspaces.Up');
  }

  const elsewhere = await runAce({
    args: ['stop', '-d', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(envelope(elsewhere.stdout).result.errors, [{ id: 'arguments_invalid' }]);
});

// `ace compose <args>`: any Compose command, on this workspace's stack and nothing else.
Deno.test(
  'ace compose runs Compose with the workspace prefix and passes its exit code on',
  async () => {
    const { project } = await createProject('docker-parity-compose');
    const stack = fakeStack();

    const listed = await runAce({
      args: ['compose', 'images', '-q'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(listed.code, 0, listed.stdout);

    const images = stack.requests.find((request) => request.argv.includes('images'));
    const prefixEnd = images?.argv.indexOf('images') ?? -1;

    assertEquals(images?.argv.slice(prefixEnd), ['images', '-q']);
    assertEquals(images?.argv.includes('--project-name'), true);
    assertEquals([images?.output, images?.stdin, images?.timeoutMs], ['inherit', 'inherit', null]);

    const failing = fakeStack({ failCompose: { verb: 'build', exitCode: 17, stderr: 'boom' } });

    const failed = await runAce({
      args: ['compose', 'build'],
      cwd: project,
      runner: failing.runner,
    });

    assertEquals(failed.code, 17);

    const refusals: [string[], string][] = [
      [['compose'], 'The Compose command is missing, for example: ace compose ps.'],
      [
        ['compose', '-p', 'other', 'down'],
        "Compose's own options before the command (such as -p or -f) cannot be given: Ace sets them for this workspace.",
      ],
      [['compose', 'ps'], "ace compose prints Compose's own output: drop --json."],
    ];

    for (const [args, problem] of refusals) {
      // `--json` before the command is Ace's; after `compose` it would be Compose's.
      const refused = await runAce({
        args: ['--json', ...args],
        cwd: project,
        runner: stack.runner,
      });

      const { report } = envelope(refused.stdout) as unknown as {
        report: { arguments: { problem: string } };
      };

      assertEquals(report.arguments.problem, problem, args.join(' '));
    }
  },
);
