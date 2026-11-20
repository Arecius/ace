import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { plainStyle } from '@/cli/style.ts';
import { createWorking } from '@/cli/working.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { composeTail, fakeStack } from './helpers/fake-docker.ts';
import { createProject, testRoot } from './helpers/derived-project.ts';

const erase = '\r\x1b[2K';

function working(afterMs = 400) {
  const written: string[] = [];
  let time = 0;

  const line = createWorking({
    write: (text) => written.push(text),
    now: () => time,
    afterMs,
    style: plainStyle,
  });

  return {
    line,
    written,
    at: (ms: number) => {
      time = ms;
    },
  };
}

Deno.test('the working line shows after a quiet moment, names the step and counts seconds', () => {
  const { line, written, at } = working();

  line.step('Workspaces.Derive');
  at(399);
  line.tick();
  assertEquals(written, []);

  at(400);
  line.tick();
  line.step('Stacks.Up');
  line.step('Stacks.ResolvePorts');
  at(3100);
  line.tick();

  assertEquals(written, [`${erase}⠋ Reading the project… 0s`, `${erase}⠙ Starting the stack… 3s`]);
});

Deno.test('the working line is removed before other output and waits for quiet again', () => {
  const { line, written, at } = working();

  at(500);
  line.tick();
  line.wrote('  ✓ web  started\n');
  at(800);
  line.tick();
  at(900);
  line.tick();

  assertEquals(written, [`${erase}⠋ Working… 0s`, erase, `${erase}⠙ Working… 0s`]);
});

Deno.test('the working line stays away from an unfinished line, such as a question', () => {
  const { line, written, at } = working();

  line.wrote('Remove 2 volumes? [y/N] ');
  at(5000);
  line.tick();
  assertEquals(written, []);

  line.wrote('\n');
  at(5400);
  line.tick();
  assertEquals(written, [`${erase}⠋ Working… 5s`]);
});

Deno.test('the working line is not drawn while a program holds the terminal, or after stop', () => {
  const { line, written, at } = working();

  at(500);
  line.tick();

  const release = line.hold();

  at(2000);
  line.tick();
  assertEquals(written, [`${erase}⠋ Working… 0s`, erase]);

  release();
  at(2399);
  line.tick();
  assertEquals(written.length, 2);

  at(2400);
  line.tick();
  assertEquals(written[2], `${erase}⠙ Working… 2s`);

  line.stop();
  at(9000);
  line.tick();
  assertEquals(written, [`${erase}⠋ Working… 0s`, erase, `${erase}⠙ Working… 2s`, erase]);
});

function slow(runner: ProcessRunner, slowed: (argv: string[]) => boolean, ms: number) {
  return {
    run: async (request: Parameters<ProcessRunner['run']>[0]) => {
      if (slowed(request.argv)) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        });
      }

      return runner.run(request);
    },
  };
}

async function run(args: string[], cwd: string, runner: ProcessRunner, workingLine: boolean) {
  let stdout = '';
  let stderr = '';

  const code = await runCli({
    args,
    cwd,
    environment: {},
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    runner,
    probe: () => Promise.resolve(true),
    ...(workingLine ? { working: { afterMs: 0, everyMs: 5 } } : {}),
  });

  return { code, stdout, stderr };
}

Deno.test('ace up on a terminal shows the working line while Compose is silent', async () => {
  const { project } = await createProject('working-up');
  const stack = fakeStack();
  const runner = slow(stack.runner, (argv) => composeTail(argv)[0] === 'up', 120);

  const shown = await run(['up'], project, runner, true);

  assertEquals(shown.code, 0);
  assertEquals(shown.stderr.includes('Starting the stack… 0s'), true);
  assertEquals(shown.stderr.endsWith(erase), true);
  assertEquals(shown.stdout.includes(erase), false);
  assertEquals(shown.stdout.split('\n')[0], 'shop · default is up');
});

Deno.test('the working line is absent without a terminal and with --json', async () => {
  const plain = await createProject('working-plain');

  const piped = await run(
    ['up'],
    plain.project,
    slow(fakeStack().runner, () => true, 5),
    false,
  );

  assertEquals([piped.code, piped.stderr], [0, '']);

  const json = await createProject('working-json');

  const asked = await run(
    ['up', '--json', '--quiet'],
    json.project,
    slow(fakeStack().runner, () => true, 5),
    true,
  );

  assertEquals([asked.code, asked.stderr], [0, '']);
});

Deno.test('the working line is absent from help, which prints at once', async () => {
  const cwd = join(testRoot, 'working-help');

  await Deno.mkdir(cwd, { recursive: true });

  const help = await run(['help'], cwd, fakeStack().runner, true);

  assertEquals([help.code, help.stderr], [0, '']);
});
