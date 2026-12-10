import { assertEquals } from '@std/assert';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { composeTail, fakeStack } from './helpers/fakeDocker.ts';
import { createProject, fixtureProjectName, runAce } from './helpers/derivedProject.ts';

// Compose writes its steps on standard error while it runs; the fake writes these for one verb.
function reporting(runner: ProcessRunner, verb: string, lines: string[]): ProcessRunner {
  return {
    run: (request) => {
      if (request.argv[0] === 'compose' && composeTail(request.argv)[0] === verb) {
        // Split mid-line, as a pipe may deliver it.
        const text = lines.map((line) => `${line}\n`).join('');
        const half = Math.floor(text.length / 2);

        for (const part of [text.slice(0, half), text.slice(half)]) {
          request.onOutput?.(new TextEncoder().encode(part), 'stderr');
        }
      }

      return runner.run(request);
    },
  };
}

Deno.test(
  'ace up, stop, restart and down show the steps Compose reports as they come',
  async () => {
    const { project } = await createProject('compose-steps');
    const name = await fixtureProjectName('compose-steps');
    const stack = fakeStack();

    const up = await runAce({
      args: ['up'],
      cwd: project,
      runner: reporting(stack.runner, 'up', [
        ` Network ${name}_default  Creating`,
        ` Network ${name}_default  Creating`,
        ` Network ${name}_default  Created`,
        ` Container ${name}-web-1  Starting`,
        ` Container ${name}-web-1  Started`,
        'time="2026-10-25T12:00:00Z" level=warning msg="a line that is not a step"',
      ]),
    });

    assertEquals(up.code, 0);

    assertEquals(
      up.stderr,
      '  … network default  creating\n' +
        '  ✓ network default  created\n' +
        '  … web  starting\n' +
        '  ✓ web  started\n',
    );

    assertEquals(up.stdout.split('\n')[0], 'shop · default is up');

    for (const [verb, args, said] of [
      ['stop', ['stop'], 'Stopped'],
      ['restart', ['restart'], 'Started'],
      ['down', ['down'], 'Removed'],
    ] as const) {
      const result = await runAce({
        args: [...args],
        cwd: project,
        runner: reporting(stack.runner, verb, [` Container ${name}-store-1  ${said}`]),
      });

      assertEquals(
        [verb, result.code, result.stderr],
        [verb, 0, `  ✓ store  ${said.toLowerCase()}\n`],
      );
    }
  },
);

Deno.test(
  'the steps of Compose are events with --json and written as they are with --raw',
  async () => {
    const json = await createProject('compose-steps-json');
    const jsonName = await fixtureProjectName('compose-steps-json');
    const line = ` Container ${jsonName}-web-1  Started`;

    const events = await runAce({
      args: ['up', '--json'],
      cwd: json.project,
      runner: reporting(fakeStack().runner, 'up', [line]),
    });

    const steps = events.stderr
      .trim()
      .split('\n')
      .map((text) => JSON.parse(text) as { event: string; operation: string; context: unknown })
      .filter((event) => event.event === 'compose_step');

    assertEquals(
      steps.map(({ operation, context }) => ({ operation, context })),
      [{ operation: 'Compose', context: { line } }],
    );

    const quiet = await runAce({
      args: ['down', '--json', '--quiet'],
      cwd: json.project,
      runner: reporting(fakeStack().runner, 'down', [line]),
    });

    assertEquals(quiet.stderr, '');

    const raw = await createProject('compose-steps-raw');
    const rawName = await fixtureProjectName('compose-steps-raw');
    const rawLine = ` Container ${rawName}-web-1  Started`;

    const written = await runAce({
      args: ['up', '--raw'],
      cwd: raw.project,
      runner: reporting(fakeStack().runner, 'up', [rawLine]),
    });

    assertEquals([written.code, written.stderr], [0, `${rawLine}\n`]);
  },
);
