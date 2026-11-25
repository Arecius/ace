import { assertEquals } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { sizeScript } from '@/volumes/helper.ts';
import { composeTail, fakeStack, outcome, serviceImage } from './helpers/fake-docker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  manifestText,
  runAce,
} from './helpers/derived-project.ts';

const question =
  'Seeding needs a full copy, and Ace stops the service of the workspace it copies from ' +
  'until the copy is done (minutes for a large volume).\nAre you sure you want to continue? [y/N]: ';

// A project whose volume `records` is seeded from the workspace `default`, which has it and
// whose service `store` (container `store-1`) is running. `answer` is what the terminal gives.
async function seeding(name: string, answer = '') {
  const { base, project } = await createProject(name);
  const source = `${await fixtureProjectName(name)}_records`;
  const target = `${await fixtureProjectName(name, 'feature')}_records`;

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText().replace('purpose: development', 'purpose: development, seed: default'),
  );

  const stack = fakeStack({
    objects: { [`volume:${source}`]: {}, [`image:${serviceImage}`]: {} },
  });

  // Docker's part in a seed, which the stack fake does not play.
  const pauses: string[][] = [];

  const runner: ProcessRunner = {
    run(request: ProcessRequest) {
      const { argv } = request;
      const answered = (stdout = '') => Promise.resolve(succeed(outcome({ stdout })));

      if (request.executable === '/bin/sh' && argv.at(-1)?.includes('read -r answer')) {
        return answered(answer);
      }

      if (request.executable !== 'docker') {
        return stack.runner.run(request);
      }

      if (argv[0] === 'ps' && argv.includes(`volume=${source}`)) {
        return answered('store-1\trunning\t\n');
      }

      if (argv[0] === 'run') {
        return answered(argv.at(-1) === sizeScript ? '10\n1000\n' : 'records.db\n');
      }

      if (argv[0] === 'stop' || argv[0] === 'start') {
        pauses.push(argv);

        return answered();
      }

      if (argv[0] === 'volume' && argv[1] === 'create') {
        stack.objects[`volume:${argv.at(-1)}`] = Object.fromEntries(
          argv.flatMap((word, index) =>
            argv[index - 1] === '--label' ? [word.split('=') as [string, string]] : [],
          ),
        );

        return answered();
      }

      return stack.runner.run(request);
    },
  };

  const started = () =>
    stack.requests.filter((r) => r.argv[0] === 'compose' && composeTail(r.argv)[0] === 'up').length;

  const up = (args: string[], inputIsTerminal = true) =>
    runAce({
      args: ['up', '-w', 'feature', '--seed-strategy', 'copy', ...args],
      cwd: project,
      runner,
      inputIsTerminal,
    });

  return { base, up, stack, pauses, started, source, target };
}

function reportOf(stdout: string): Record<string, unknown> {
  return (JSON.parse(stdout) as { report: Record<string, unknown> }).report;
}

const seeded = (source: string, target: string) => [
  {
    key: 'records',
    target,
    from: 'default',
    source,
    strategy: 'copy',
    paused: ['store-1'],
  },
];

Deno.test('ace up asks before a seed stops a running source, and a yes goes on', async () => {
  const { base, up, stack, pauses, started, target } = await seeding('up-seed-yes', 'y\n');
  const { code, stdout, stderr } = await up([]);

  assertEquals(code, 0, stderr);
  assertEquals(stderr.split(question).length, 2);

  assertEquals(pauses, [
    ['stop', 'store-1'],
    ['start', 'store-1'],
  ]);

  assertEquals(`volume:${target}` in stack.objects, true);
  assertEquals(started(), 1);
  // The workspace this command created is still reported as created after the question.
  assertEquals(stdout.includes('Created workspace feature'), true, stdout);
  assertEquals((await Deno.stat(join(base, 'shop-workspaces', 'feature'))).isDirectory, true);
});

Deno.test('ace up starts nothing when the seed question is answered no', async () => {
  const { up, stack, pauses, started, target } = await seeding('up-seed-no', 'n\n');
  const { code, stderr } = await up([]);

  assertEquals(code, 2);
  assertEquals(stderr.split(question).length, 2);
  assertEquals(pauses, []);
  assertEquals(`volume:${target}` in stack.objects, false);
  assertEquals(started(), 0);
});

Deno.test(
  'ace up refuses the seed when there is nobody to ask, and -f needs no answer',
  async () => {
    const unasked = await seeding('up-seed-json');
    const refused = await unasked.up(['--json'], false);
    const refusal = envelope(refused.stdout);

    assertEquals(refused.code, 2);
    assertEquals(refused.stderr.includes('Are you sure'), false);
    assertEquals(refusal.operation, 'Workspaces.Up');
    assertEquals(refusal.workspace, 'feature');
    assertEquals(refusal.result.errors, [{ id: 'volume_seed_confirmation_required' }]);
    assertEquals(reportOf(refused.stdout), {
      setup: { cloned: [], environmentFiles: [] },
      seeded: [],
    });

    assertEquals(unasked.pauses, []);
    assertEquals(unasked.started(), 0);

    const forced = await seeding('up-seed-force');
    const { code, stdout, stderr } = await forced.up(['-f', '--json']);
    const parsed = envelope(stdout);

    assertEquals(code, 0, stderr);
    assertEquals(stderr.includes('Are you sure'), false);

    const data = parsed.result.data as { created: boolean; seeded: unknown };

    assertEquals(data.created, true);
    assertEquals(data.seeded, seeded(forced.source, forced.target));

    assertEquals(Object.keys(reportOf(stdout)), ['setup', 'readinessUnverified', 'startupTasks']);

    assertEquals(forced.pauses, [
      ['stop', 'store-1'],
      ['start', 'store-1'],
    ]);

    assertEquals(forced.started(), 1);
  },
);
