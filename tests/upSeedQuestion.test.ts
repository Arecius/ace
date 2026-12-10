import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { sizeScript } from '@/volumes/lib/scripts.ts';
import { succeed } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { parseArguments } from '@/cli/arguments.ts';
import { runUp } from '@/cli/up.ts';
import { composeTail, fakeStack, outcome, serviceImage } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  git,
  manifestText,
  runAce,
  withRealGit,
} from './helpers/derivedProject.ts';

const question =
  'Seeding needs a full copy, and Ace stops the service of the workspace it copies from ' +
  'until the copy is done (minutes for a large volume).\nAre you sure you want to continue? [y/N]: ';

// A project whose volume `records` is seeded from the workspace `default`, which has it and
// whose service `store` (container `store-1`) is running. `answer` is what the terminal gives.
// With `withCache`, a second volume `cache`, seeded first and held by no service, is seeded before
// the question comes up. With `withVariant`, the manifest declares the variant `online`.
async function seeding(name: string, answer = '', { withCache = false, withVariant = false } = {}) {
  const { base, project } = await createProject(name);
  const source = `${await fixtureProjectName(name)}_records`;
  const target = `${await fixtureProjectName(name, 'feature')}_records`;
  const cacheSource = `${await fixtureProjectName(name)}_cache`;

  const seed = 'purpose: development, seed: default';

  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    manifestText(
      withVariant ? ['variants: { online: { variables: { SHOP_OFFLINE: "false" } } }'] : [],
    ).replace(
      'resources: { volumes: { records: { scope: workspace, persistent: true, purpose: development } } }',
      `resources: { volumes: { ${
        withCache ? `cache: { scope: workspace, persistent: true, ${seed} }, ` : ''
      }records: { scope: workspace, persistent: true, ${seed} } } }`,
    ),
  );

  const stack = fakeStack({
    volumes: withCache ? ['cache', 'records'] : ['records'],
    objects: {
      [`volume:${source}`]: {},
      ...(withCache ? { [`volume:${cacheSource}`]: {} } : {}),
      [`image:${serviceImage}`]: {},
    },
  });

  // Docker's part in a seed, which the stack fake does not play.
  const pauses: string[][] = [];

  const runner: ProcessRunner = {
    run(request: ProcessRequest) {
      const { argv } = request;
      const answered = (stdout = '') => Promise.resolve(outcome({ stdout }));

      if (request.executable === '/bin/sh' && argv.at(-1)?.includes('read -r answer')) {
        return answered(answer);
      }

      if (request.executable !== 'docker') {
        return stack.runner.run(request);
      }

      if (argv[0] === 'ps' && argv.includes(`volume=${source}`)) {
        return answered('store-1\trunning\t\tstore\n');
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

  return { base, up, stack, pauses, started, source, target, cacheSource, runner, project };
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

  assertStringIncludes(
    stderr,
    'Stopping store of workspace default so that volume records is copied while nothing writes to it',
  );

  assertStringIncludes(stderr, 'Started store of workspace default again');
  assertEquals(`volume:${target}` in stack.objects, true);
  assertEquals(started(), 1);
  // The workspace this command created is still reported as created after the question.
  assertEquals(stdout.includes('Created workspace feature'), true, stdout);
  assertEquals((await Deno.stat(join(base, 'shop-workspaces', 'feature'))).isDirectory, true);
});

Deno.test('a worktree created before the seed question still says where it starts', async () => {
  const { project, runner } = await seeding('up-seed-start', 'y\n');

  await git(project, 'init', '-q', '-b', 'main');
  await git(project, 'add', '.');
  await git(project, 'commit', '-q', '-m', 'init');

  const commit = await git(project, 'rev-parse', 'HEAD');

  const { code, stdout, stderr } = await runAce({
    args: ['up', '-w', 'feature', '--seed-strategy', 'copy'],
    cwd: project,
    runner: withRealGit(runner),
    inputIsTerminal: true,
  });

  assertEquals(code, 0, stderr);
  assertEquals(stderr.split(question).length, 2);

  assertEquals(
    stdout.split('\n')[0],
    `Created workspace feature on branch ace/feature, from ${commit.slice(0, 12)} ` +
      '(the commit this checkout is on).',
  );
});

Deno.test('ace up starts nothing when the seed question is answered no', async () => {
  const { up, stack, pauses, started, target } = await seeding('up-seed-no', 'n\n');
  const { code, stdout, stderr } = await up([]);

  // A no on a terminal is a decline, not "run it on a terminal".
  assertEquals(code, 3);
  assertEquals(stdout.includes('volume_seed_declined: '), true, stdout);
  assertEquals(`${stdout}${stderr}`.includes('Run it on a terminal'), false);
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

    assertEquals(reportOf(stdout).sourceStops, [
      { workspace: 'default', volume: 'records', services: ['store'], startedAgain: true },
    ]);

    assertEquals(Object.keys(reportOf(stdout)).sort(), [
      'readinessUnverified',
      'setup',
      'sourceStops',
      'startupTasks',
    ]);

    assertEquals(forced.pauses, [
      ['stop', 'store-1'],
      ['start', 'store-1'],
    ]);

    assertEquals(forced.started(), 1);
  },
);

Deno.test(
  'a yes to the seed question reports every volume seeded, those before it too',
  async () => {
    const { runner, project, source, target, cacheSource } = await seeding('up-seed-two', '', {
      withCache: true,
    });

    const feature = await fixtureProjectName('up-seed-two', 'feature');
    const parsed = parseArguments(['up', '-w', 'feature', '--seed-strategy', 'copy']);

    assertEquals(parsed.success, true);

    if (!parsed.success) {
      return;
    }

    const report: Record<string, unknown> = {};

    const trace: Trace = {
      invocationId: 'invocation-1',
      projectId: null,
      workspaceId: null,
      report,
      emit: () => {},
    };

    const asked: string[] = [];

    const result = await runUp({
      input: parsed.data,
      cwd: project,
      trace,
      runner,
      signal: new AbortController().signal,
      onContext: () => {},
      question: (text) => {
        asked.push(text);

        return Promise.resolve(succeed(true));
      },
    });

    assertEquals(asked, [question]);
    assertEquals(result.success ? [] : result.errors, []);

    const data = result.success ? (result.data as { seeded: unknown }) : null;

    assertEquals(data?.seeded, [
      {
        key: 'cache',
        target: `${feature}_cache`,
        from: 'default',
        source: cacheSource,
        strategy: 'copy',
        paused: [],
      },
      ...seeded(source, target),
    ]);

    // The refused first call's list does not stay behind in the report next to the result's.
    assertEquals('seeded' in report, false);
  },
);

Deno.test('a declined seed question does not save the variant that was asked for', async () => {
  const { up, base } = await seeding('up-seed-variant', 'n\n', { withVariant: true });
  const { code } = await up(['--variant', 'online']);

  assertEquals(code, 3);

  assertEquals(
    await Deno.stat(join(base, 'shop-workspaces', 'feature', '.ace', 'variant.json')).catch(
      (error) => error.name,
    ),
    'NotFound',
  );
});
