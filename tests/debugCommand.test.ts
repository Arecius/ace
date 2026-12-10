import { assertEquals } from '@std/assert';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { composeTail, fakeStack, outcome } from './helpers/fakeDocker.ts';
import { createProject, envelope, fixtureProjectName, runAce } from './helpers/derivedProject.ts';

const project = await fixtureProjectName('debug');

const declared = [
  'variants: { debug: { variables: { STORE_DEBUG: "1" } } }',
  'debug: { web: { terminal: true, port: web }, store: { terminal: true, variant: debug } }',
];

// The stack's Docker with `web` running on a terminal, and a Compose that attaches and is left
// with a detach, which it calls an error.
function debugging() {
  const stack = fakeStack({
    terminals: ['web'],
    containers: [
      { name: `${project}-web-1`, project, service: 'web', status: 'running', hostPorts: {} },
    ],
  });

  const attached: string[][] = [];

  const runner: ProcessRunner = {
    run(request) {
      const tail = request.executable === 'docker' ? composeTail(request.argv) : [];

      if (tail[0] === 'attach') {
        attached.push(tail);

        return Promise.resolve(outcome({ exitCode: 1 }));
      }

      return stack.runner.run(request);
    },
  };

  return { runner, attached };
}

Deno.test('ace debug lists the debuggers, and names one without a terminal to attach', async () => {
  const { project: cwd } = await createProject('debug', declared);
  const { runner, attached } = debugging();

  const listed = await runAce({ args: ['debug', '--json'], cwd, runner });

  assertEquals(listed.code, 0, listed.stdout);
  assertEquals(envelope(listed.stdout).operation, 'Debug.Fetch');

  assertEquals(envelope(listed.stdout).result.data, {
    debuggers: [
      {
        service: 'web',
        running: true,
        terminal: true,
        address: { host: '127.0.0.1', port: 38080 },
        listening: false,
        variant: null,
        variantActive: null,
      },
      {
        service: 'store',
        running: false,
        terminal: true,
        address: null,
        listening: null,
        variant: 'debug',
        variantActive: false,
      },
    ],
  });

  const human = await runAce({ args: ['debug'], cwd, runner });

  assertEquals(human.code, 0, human.stdout);

  assertEquals(human.stdout.split('\n'), [
    'shop · default debuggers',
    '  web    running                       terminal  127.0.0.1:38080 (nothing listens)',
    '  store  needs ace up --variant debug  terminal',
    "ace debug web, run on a terminal, attaches to the service's terminal.",
    '',
  ]);

  // Named with nobody at a terminal: its address, and nothing is attached.
  const named = await runAce({ args: ['debug', 'web'], cwd, runner });

  assertEquals(named.code, 0, named.stdout);
  assertEquals(named.stdout.includes('127.0.0.1:38080'), true, named.stdout);
  assertEquals(attached, []);
});

Deno.test('ace debug on a terminal attaches to the service and says how to leave', async () => {
  const { project: cwd } = await createProject('debug', declared);
  const { runner, attached } = debugging();

  const ran = await runAce({ args: ['debug', 'web'], cwd, runner, inputIsTerminal: true });

  assertEquals(ran.code, 0, ran.stdout + ran.stderr);
  assertEquals(attached, [['attach', 'web']]);
  assertEquals(ran.stdout, 'Left the terminal of web; it keeps running.\n');

  assertEquals(
    ran.stderr.includes('Leave with Ctrl-P then Ctrl-Q; Ctrl-C goes to the service'),
    true,
    ran.stderr,
  );

  assertEquals(ran.stderr.includes("An editor's debugger connects to 127.0.0.1:38080."), true);

  const second = debugging();

  const numbered = await runAce({
    args: ['debug', 'web', '--index', '2'],
    cwd,
    runner: second.runner,
    inputIsTerminal: true,
  });

  assertEquals(numbered.code, 2, numbered.stdout);

  assertEquals(
    numbered.stdout,
    'debug_index_unknown: No running container of web has the number 2. ace status shows the ones that run.\n',
  );

  assertEquals(second.attached, []);

  // --json never takes the terminal.
  const scripted = debugging();

  const json = await runAce({
    args: ['debug', 'web', '--json'],
    cwd,
    runner: scripted.runner,
    inputIsTerminal: true,
  });

  assertEquals(envelope(json.stdout).operation, 'Debug.Fetch');
  assertEquals(scripted.attached, []);
});

Deno.test('ace debug says why a service cannot be debugged', async () => {
  const { project: cwd } = await createProject('debug', declared);
  const { runner, attached } = debugging();

  const unknown = await runAce({ args: ['debug', 'ghost'], cwd, runner, inputIsTerminal: true });

  assertEquals(unknown.code, 2, unknown.stdout);

  assertEquals(
    unknown.stdout,
    'debug_service_unknown: ace.yaml declares no debugger for ghost: add it under debug, with terminal: true or a port. ace debug lists the ones declared.\n',
  );

  const variant = await runAce({ args: ['debug', 'store'], cwd, runner, inputIsTerminal: true });

  assertEquals(variant.code, 3, variant.stdout);

  assertEquals(
    variant.stdout,
    'debug_variant_inactive: Debugging store needs the variant debug, and the stack runs none. Start it with ace up --variant debug.\n',
  );

  assertEquals(attached, []);
});
