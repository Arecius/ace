import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import type { ProcessRequest, ProcessRunner } from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { planSetup, setup } from './helpers/setup.ts';
import { testRoot } from './helpers/testRoot.ts';

async function git(cwd: string, args: string[]): Promise<void> {
  const result = await new Deno.Command('git', { args, cwd }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

async function symlink(target: string, path: string): Promise<void> {
  const result = await new Deno.Command('/bin/ln', { args: ['-s', target, path] }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }
}

async function createRemote({
  root,
  name,
  prepare,
}: {
  root: string;
  name: string;
  prepare: (source: string) => Promise<void>;
}): Promise<string> {
  const source = join(root, `${name}-source`);
  const remote = join(root, `${name}.git`);

  await Deno.mkdir(source);
  await prepare(source);
  await git(source, ['init', '--initial-branch=main']);
  await git(source, ['config', 'user.email', 'fixture@example.test']);
  await git(source, ['config', 'user.name', 'Fixture']);
  await git(source, ['add', '.']);
  await git(source, ['commit', '-m', 'fixture']);
  await git(root, ['clone', '--bare', source, remote]);

  return remote;
}

async function writeProject({
  project,
  repositories,
}: {
  project: string;
  repositories: string[];
}): Promise<void> {
  await Deno.mkdir(project);
  await Deno.writeTextFile(join(project, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: setup-safety }',
      'compose: { files: [compose.yaml] }',
      ...(repositories.length ? ['repositories:', ...repositories] : ['repositories: {}']),
      'defaults: { services: [web] }',
    ].join('\n'),
  );
}

function repository({
  key,
  path,
  remote,
  environmentFiles = true,
}: {
  key: string;
  path: string;
  remote: string;
  environmentFiles?: boolean;
}): string[] {
  return [
    `  ${key}:`,
    `    path: ${path}`,
    `    remote: ${remote}`,
    ...(environmentFiles
      ? [
          '    environmentFiles:',
          '      - { source: .env.example, destination: .env, workspaceSource: primary }',
        ]
      : []),
  ];
}

function createHarness() {
  const requests: ProcessRequest[] = [];
  const process = createProcessRunner();

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      return process.run(request);
    },
  };

  return { runner, requests };
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return false;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return true;
    }

    throw error;
  }
}

Deno.test('setup rejects a repository path escaping through a symlinked parent', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const project = join(root, 'project');
  const outside = join(root, 'outside');

  try {
    await writeProject({
      project,
      repositories: repository({
        key: 'backend',
        path: 'link/backend',
        remote: join(root, 'unused.git'),
        environmentFiles: false,
      }),
    });

    const { runner, requests } = createHarness();

    await Deno.mkdir(outside);
    await symlink(outside, join(project, 'link'));

    const plan = await planSetup(project);

    assertEquals(plan.result, { success: false, errors: [{ id: 'repository_path_invalid' }] });
    assertEquals(requests, []);
    assertEquals([...Deno.readDirSync(outside)], []);
    assertEquals(await pathMissing(join(root, 'state', 'journals')), true);

    const done = await setup(project, runner);

    assertEquals(done.result, { success: false, errors: [{ id: 'repository_path_invalid' }] });
    assertEquals(
      requests.filter((request) => request.executable === 'git' && request.argv[0] === 'clone'),
      [],
    );

    assertEquals([...Deno.readDirSync(outside)], []);
    assertEquals(await pathMissing(join(root, 'state', 'journals')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('setup rejects an environment source symlink escaping the repository', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const project = join(root, 'project');
  const outside = join(root, 'outside.env');

  try {
    await Deno.writeTextFile(outside, 'OUTSIDE=secret\n');

    const remote = await createRemote({
      root,
      name: 'backend',
      prepare: async (source) => {
        await symlink(outside, join(source, '.env.example'));
      },
    });

    await writeProject({
      project,
      repositories: repository({ key: 'backend', path: 'backend', remote }),
    });

    const done = await setup(project, createHarness().runner);

    assertEquals(done.result, { success: false, errors: [{ id: 'source_path_invalid' }] });
    assertEquals(await Deno.readTextFile(outside), 'OUTSIDE=secret\n');
    assertEquals(await pathMissing(join(project, 'backend', '.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('setup rejects an environment destination parent escaping the repository', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const project = join(root, 'project');
  const outside = join(root, 'outside');

  try {
    await Deno.mkdir(outside);

    const remote = await createRemote({
      root,
      name: 'backend',
      prepare: async (source) => {
        await Deno.writeTextFile(join(source, '.env.example'), 'VALUE=fixture\n');
        await symlink(outside, join(source, 'config'));
      },
    });

    await writeProject({
      project,
      repositories: [
        '  backend:',
        '    path: backend',
        `    remote: ${remote}`,
        '    environmentFiles:',
        '      - { source: .env.example, destination: config/.env, workspaceSource: primary }',
      ],
    });

    const done = await setup(project, createHarness().runner);

    assertEquals(done.result, { success: false, errors: [{ id: 'source_path_invalid' }] });
    assertEquals(await pathMissing(join(outside, '.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('failed setup exposes the exact completed inventory', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const project = join(root, 'project');

  try {
    const remote = await createRemote({
      root,
      name: 'a',
      prepare: async (source) => {
        await Deno.writeTextFile(join(source, '.env.example'), 'VALUE=a\n');
      },
    });

    await writeProject({
      project,
      repositories: [
        ...repository({ key: 'b', path: 'b', remote: join(root, 'missing.git') }),
        ...repository({ key: 'a', path: 'a', remote }),
      ],
    });

    const done = await setup(project, createHarness().runner);

    assert(!done.result.success);
    assertEquals(done.result.errors, [{ id: 'source_missing' }]);
    assertEquals('data' in done.result, false);
    assertEquals(done.report.setup, {
      cloned: ['a'],
      environmentFiles: [join(project, 'a', '.env')],
    });

    assertEquals(await Deno.readTextFile(join(project, 'a', '.env')), 'VALUE=a\n');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'the removed setup commands and --offline are invalid input before process or project writes',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const project = join(root, 'project');

    try {
      await writeProject({ project, repositories: [] });

      const { runner, requests } = createHarness();
      const outputs: string[] = [];

      const options = {
        cwd: project,
        environment: {},
        runner,
        stdout: (output: string) => {
          outputs.push(output);
        },
        stderr: () => {},
      };

      const beforeManifest = await Deno.readFile(join(project, 'ace.yaml'));
      const beforeCompose = await Deno.readFile(join(project, 'compose.yaml'));
      const beforeEntries = [...Deno.readDirSync(project)].map((entry) => entry.name).sort();

      for (const args of [
        ['setup'],
        ['setup', 'extra'],
        ['setup', '--create'],
        ['plan', 'setup'],
        ['plan', 'setup', 'extra'],
        ['up', '--offline'],
        ['plan', 'up', '--offline'],
      ]) {
        const exit = await runCli({
          ...options,
          args: [...args, '--json'],
        });

        const envelope = JSON.parse(outputs.pop()!);

        assertEquals(exit, 2, args.join(' '));
        assertEquals(envelope.result.errors, [{ id: 'arguments_invalid' }], args.join(' '));
      }

      assertEquals(requests, []);
      assertEquals([...Deno.readDirSync(project)].map((entry) => entry.name).sort(), beforeEntries);
      assertEquals(await Deno.readFile(join(project, 'ace.yaml')), beforeManifest);
      assertEquals(await Deno.readFile(join(project, 'compose.yaml')), beforeCompose);
      assertEquals(await pathMissing(join(root, 'state', 'journals')), true);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('setup preserves a pre-existing environment file byte-identical', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });
  const project = join(root, 'project');

  try {
    const remote = await createRemote({
      root,
      name: 'backend',
      prepare: async (source) => {
        await Deno.writeTextFile(join(source, '.env.example'), 'VALUE=fixture\n');
      },
    });

    await writeProject({
      project,
      repositories: repository({ key: 'backend', path: 'backend', remote }),
    });

    await git(project, ['clone', '--', remote, join(project, 'backend')]);

    const existing = new Uint8Array([0, 255, 10, 65, 61, 49, 10]);
    await Deno.writeFile(join(project, 'backend', '.env'), existing);

    const done = await setup(project, createHarness().runner);

    assert(done.result.success);
    assertEquals((done.result.data as { environmentFiles: string[] }).environmentFiles, []);
    assertEquals(await Deno.readFile(join(project, 'backend', '.env')), existing);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
