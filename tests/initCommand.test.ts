/* eslint-disable no-template-curly-in-string -- Compose interpolation (${NAME}) is what these tests read and write */
import { assertEquals, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { parse } from '@std/yaml';
import type { ProcessOutcome, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { envelope, git, runAce, testRoot, withRealGit } from './helpers/derivedProject.ts';
import { outcome } from './helpers/fakeDocker.ts';

const compose = `services:
  web:
    image: nginx:1.27-alpine
    ports:
      - "8080:80"
`;

async function withProject(run: (project: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const project = join(root, 'shop');

  await Deno.mkdir(project);
  await Deno.writeTextFile(join(project, 'compose.yaml'), compose);
  await git(project, 'init', '--quiet', '--initial-branch=main');

  try {
    await run(project);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function ace(project: string, ...args: string[]) {
  return runAce({ args, cwd: project, runner: createProcessRunner() });
}

Deno.test('ace plan init --json gives the file and the edits, and writes nothing', () =>
  withProject(async (project) => {
    const { code, stdout } = await ace(project, 'plan', 'init', '--json');
    const result = envelope(stdout);
    const data = result.result.data as { manifest: string; edits: unknown[] };

    assertEquals(code, 0);
    assertEquals(result.operation, 'Projects.Init.Plan');
    assertEquals(data.manifest.split('\n')[2], '  id: shop');

    assertEquals(data.edits, [
      {
        file: 'compose.yaml',
        service: 'web',
        reason: 'port',
        line: 5,
        old: '      - "8080:80"',
        new: '      - "127.0.0.1:${ACE_PORT_WEB:-8080}:80"',
      },
    ]);

    assertEquals((await Array.fromAsync(Deno.readDir(project))).length, 2);
  }),
);

Deno.test('ace init writes ace.yaml, says what to change, and refuses a second time', () =>
  withProject(async (project) => {
    const first = await ace(project, 'init');

    assertEquals(first.code, 0);

    assertEquals(
      first.stdout,
      [
        `Wrote ace.yaml for shop: ${join(project, 'ace.yaml')}`,
        '',
        'Change compose.yaml before ace up (Ace never edits it):',
        "Ace refuses the stack until then, as a second copy cannot share a fixed host port or a container's name.",
        '  compose.yaml:5 (web): publish through the variable',
        '    -       - "8080:80"',
        '    +       - "127.0.0.1:${ACE_PORT_WEB:-8080}:80"',
        '',
        'Notes:',
        '  - Commit compose.yaml before ace up -w <name>: a new workspace is a worktree of the commit you are on and holds only what is committed. Commit ace.yaml too, so each branch carries its own.',
        '',
        'Next: ace up, then ace up -w <name> for a second copy.',
        '',
      ].join('\n'),
    );

    assertEquals(await Deno.readTextFile(join(project, 'compose.yaml')), compose);

    const second = await ace(project, 'init');

    assertEquals(second.code, 3);

    assertEquals(
      second.stdout,
      'manifest_exists: This folder already has an ace.yaml, and ace init never overwrites it. Edit it, or remove it and run ace init again.\n',
    );
  }),
);

Deno.test('ace init outside Git says what ace up -w will ask for', () =>
  withProject(async (project) => {
    await Deno.remove(join(project, '.git'), { recursive: true });

    const { code, stdout } = await ace(project, 'init');

    assertEquals(code, 0);

    assertEquals(
      stdout.split('\n').filter((line) => line.startsWith('  - ')),
      [
        '  - This folder is not a Git repository, so ace up -w <name> is refused. Run git init and commit your files, or set workspaces.mode: directory in ace.yaml for a stack that runs only images.',
      ],
    );
  }),
);

Deno.test('ace init refuses a Compose file it cannot read with exit code 2', () =>
  withProject(async (project) => {
    await Deno.writeTextFile(join(project, 'compose.yaml'), 'services: [web\n');

    const { code, stdout } = await ace(project, 'init', '--json');

    assertEquals(code, 2);
    assertEquals(envelope(stdout).result.errors, [{ id: 'compose_file_invalid' }]);
  }),
);

const stores = `services:
  db:
    image: postgres:16-alpine
volumes:
  pgdata:
  cache:
`;

// A terminal that gives `answers` in turn, and a Docker that answers the size call with `sizes`.
function terminal(answers: string[], sizes: Partial<ProcessOutcome> = {}) {
  const docker: string[][] = [];
  const left = [...answers];

  const runner: ProcessRunner = withRealGit({
    run(request) {
      if (request.executable === 'docker') {
        docker.push(request.argv);

        return Promise.resolve(outcome(sizes));
      }

      return Promise.resolve(outcome({ stdout: left.shift() ?? '' }));
    },
  });

  return { runner, docker, left };
}

const sizeCall = [
  'system',
  'df',
  '--verbose',
  '--format',
  '{{range .Volumes}}{{.Name}}{{"\\t"}}{{.Size}}{{println}}{{end}}',
];

const measuring = 'Reading the volume sizes from Docker (up to 30 s)...\n';

const question = (volume: string, size: string) =>
  `Give each new workspace a copy of volume ${volume} (${size})?\n` +
  "It is copied at the first ace up -w, with the source's service stopped meanwhile; a full copy asks first. [y/N] ";

async function volumesWritten(project: string): Promise<unknown> {
  const manifest = parse(await Deno.readTextFile(join(project, 'ace.yaml')));

  return (manifest as { resources: { volumes: unknown } }).resources.volumes;
}

const copied = { scope: 'workspace', seed: 'default' };
const empty = { scope: 'workspace' };

function withStores(run: (project: string) => Promise<void>): Promise<void> {
  return withProject(async (project) => {
    await Deno.writeTextFile(join(project, 'compose.yaml'), stores);
    await run(project);
  });
}

Deno.test('ace init on a terminal asks for each volume with its size and writes the answers', () =>
  withStores(async (project) => {
    const { runner, docker } = terminal(['y', 'n'], {
      stdout: 'shop_pgdata\t1.2GB\nelsewhere_cache\t4kB\n',
    });

    const { code, stdout, stderr } = await runAce({
      args: ['init'],
      cwd: project,
      runner,
      inputIsTerminal: true,
      outputIsTerminal: true,
    });

    assertEquals(code, 0, stdout);
    assertEquals(
      stderr,
      measuring + question('pgdata', '1.2GB') + question('cache', 'size unknown'),
    );

    assertEquals(docker, [sizeCall]);
    assertEquals(await volumesWritten(project), { pgdata: copied, cache: empty });

    assertEquals(stdout.split('\n').slice(1, 5), [
      '',
      'Volumes:',
      '  pgdata: seeded from default',
      '  cache: not seeded',
    ]);

    assertEquals(stdout.includes('Not seeded:'), false);
  }),
);

Deno.test('ace init asks all the same when Docker cannot say the sizes', () =>
  withStores(async (project) => {
    const { runner } = terminal(['', 'yes'], { exitCode: 1, stderr: 'no daemon' });

    const { code, stderr } = await runAce({
      args: ['init'],
      cwd: project,
      runner,
      inputIsTerminal: true,
      outputIsTerminal: true,
    });

    assertEquals(code, 0);
    assertEquals(
      stderr,
      measuring + question('pgdata', 'size unknown') + question('cache', 'size unknown'),
    );

    assertEquals(await volumesWritten(project), { pgdata: empty, cache: copied });
  }),
);

Deno.test('ace init on a terminal skips Docker when only external volumes are declared', () =>
  withProject(async (project) => {
    await Deno.writeTextFile(
      join(project, 'compose.yaml'),
      stores.replace('  pgdata:\n  cache:\n', '  shared:\n    external: true\n'),
    );

    const { runner, docker, left } = terminal(['yes']);

    const { code, stderr } = await runAce({
      args: ['init'],
      cwd: project,
      runner,
      inputIsTerminal: true,
      outputIsTerminal: true,
    });

    assertEquals([code, stderr, docker, left], [0, '', [], ['yes']]);
    assertEquals(await volumesWritten(project), { shared: { scope: 'external' } });
  }),
);

Deno.test('ace init with nobody to ask seeds nothing and says how to', () =>
  withStores(async (project) => {
    // Input or output that is no terminal, and --json on one.
    for (const [args, inputIsTerminal, outputIsTerminal] of [
      [['init', '--json'], true, true],
      [['init', '--json'], false, false],
      [['init'], false, true],
      [['init'], true, false],
    ] as const) {
      const { runner, docker, left } = terminal(['y', 'y']);

      const { code, stdout, stderr } = await runAce({
        args: [...args],
        cwd: project,
        runner,
        inputIsTerminal,
        outputIsTerminal,
      });

      assertEquals(code, 0, stdout);
      assertEquals([stderr.includes('[y/N]'), docker, left], [false, [], ['y', 'y']]);
      assertEquals(await volumesWritten(project), { pgdata: empty, cache: empty });

      if (args.length === 2) {
        const data = envelope(stdout).result.data as { notes: unknown[] };

        assertEquals(data.notes[0], {
          id: 'init_volumes_not_seeded',
          volumes: ['pgdata', 'cache'],
        });
      } else {
        assertStringIncludes(
          stdout,
          '  - Not seeded: pgdata, cache. A new workspace starts with them empty. To give it a copy of the ones in default, add seed: default to the volume in ace.yaml, or pass --seed all or --seed <volume> to ace init.\n',
        );
      }

      await Deno.remove(join(project, 'ace.yaml'));
    }
  }),
);

Deno.test('ace init --seed decides without asking, also on a terminal', () =>
  withStores(async (project) => {
    for (const [flag, volumes] of [
      [['--seed', 'all'], { pgdata: copied, cache: copied }],
      [['--seed', 'none'], { pgdata: empty, cache: empty }],
      [['--seed=cache'], { pgdata: empty, cache: copied }],
      [['--seed', 'cache,pgdata'], { pgdata: copied, cache: copied }],
    ] as const) {
      const { runner, docker } = terminal([]);

      const { code, stdout, stderr } = await runAce({
        args: ['init', ...flag],
        cwd: project,
        runner,
        inputIsTerminal: true,
        outputIsTerminal: true,
      });

      assertEquals(code, 0, stdout);
      assertEquals([stderr, docker], ['', []]);
      assertEquals(await volumesWritten(project), volumes);
      assertEquals(stdout.includes('Not seeded:'), false);

      await Deno.remove(join(project, 'ace.yaml'));
    }
  }),
);

Deno.test('ace init --seed refuses a volume the Compose file does not declare', () =>
  withStores(async (project) => {
    const { code, stdout } = await ace(project, 'init', '--seed', 'pgdata,uploads');

    assertEquals(code, 2);

    assertEquals(
      stdout,
      'seed_volume_unknown: --seed names uploads, which is not under volumes in the Compose files. Name one that is, or use all or none.\n',
    );

    assertEquals(await Deno.stat(join(project, 'ace.yaml')).catch(() => null), null);
  }),
);

Deno.test('ace plan init takes --seed and never asks', () =>
  withStores(async (project) => {
    const plan = async (...flag: string[]) => {
      const { runner, docker } = terminal(['y', 'y']);

      const { stdout, stderr } = await runAce({
        args: ['plan', 'init', ...flag],
        cwd: project,
        runner,
        inputIsTerminal: true,
        outputIsTerminal: true,
      });

      assertEquals([stderr, docker], ['', []]);

      return stdout.split('\n').filter((line) => /^ {6}(pgdata|cache):|Not seeded:/.test(line));
    };

    assertEquals(await plan('--seed', 'pgdata'), [
      '      pgdata: { scope: workspace, seed: default }',
      '      cache: { scope: workspace }',
    ]);

    assertEquals((await plan()).slice(0, 2), [
      '      pgdata: { scope: workspace }',
      '      cache: { scope: workspace }',
    ]);

    assertEquals((await plan()).length, 3);
    assertEquals(await Deno.stat(join(project, 'ace.yaml')).catch(() => null), null);
  }),
);
