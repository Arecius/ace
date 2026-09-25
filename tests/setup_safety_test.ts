import { assertEquals } from '@std/assert';
import { basename, join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import {
  createProcessRunner,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';

const testRoot = '/private/tmp/ace-tests';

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

function createHarness({ root, project }: { root: string; project: string }) {
  const outputs: string[] = [];
  const requests: ProcessRequest[] = [];
  const process = createProcessRunner();

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      return process.run(request);
    },
  };

  const options = {
    cwd: project,
    environment: {},
    stateDirectory: join(root, 'state'),
    runner,
    stdout: (output: string) => {
      outputs.push(output);
    },
    stderr: () => {},
  };

  return { options, outputs, requests };
}

async function register({
  options,
  outputs,
}: {
  options: ReturnType<typeof createHarness>['options'];
  outputs: string[];
}): Promise<string> {
  const exit = await runCli({ ...options, args: ['project', 'register', 'ace.yaml', '--json'] });

  assertEquals(exit, 0, outputs.at(-1));

  return JSON.parse(outputs.pop()!).result.data.installationId;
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

    const { options, outputs, requests } = createHarness({ root, project });
    const installationId = await register({ options, outputs });

    await Deno.mkdir(outside);
    await symlink(outside, join(project, 'link'));

    const planExit = await runCli({
      ...options,
      args: ['plan', 'setup', '--project', installationId, '--json'],
    });

    const plan = JSON.parse(outputs.pop()!);

    assertEquals(planExit, 2);
    assertEquals(plan.result.errors, ['repository_path_invalid']);
    assertEquals(requests, []);
    assertEquals([...Deno.readDirSync(outside)], []);
    assertEquals(await pathMissing(join(root, 'state', 'journals')), true);

    const setupExit = await runCli({
      ...options,
      args: ['setup', '--project', installationId, '--json'],
    });

    const setup = JSON.parse(outputs.pop()!);

    assertEquals(setupExit, 2);
    assertEquals(setup.result.errors, ['repository_path_invalid']);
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

    const { options, outputs } = createHarness({ root, project });
    const installationId = await register({ options, outputs });

    const exit = await runCli({
      ...options,
      args: ['setup', '--project', installationId, '--json'],
    });

    const envelope = JSON.parse(outputs.pop()!);

    assertEquals(exit, 2);
    assertEquals(envelope.result.errors, ['source_path_invalid']);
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

    const { options, outputs } = createHarness({ root, project });
    const installationId = await register({ options, outputs });

    const exit = await runCli({
      ...options,
      args: ['setup', '--project', installationId, '--json'],
    });

    const envelope = JSON.parse(outputs.pop()!);

    assertEquals(exit, 2);
    assertEquals(envelope.result.errors, ['source_path_invalid']);
    assertEquals(await pathMissing(join(outside, '.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('failed setup exposes and journals the exact completed inventory', async () => {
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

    const { options, outputs } = createHarness({ root, project });
    const installationId = await register({ options, outputs });

    const exit = await runCli({
      ...options,
      args: ['setup', '--project', installationId, '--json'],
    });

    const envelope = JSON.parse(outputs.pop()!);

    assertEquals(exit, 3);
    assertEquals(envelope.result.errors, ['source_missing']);
    assertEquals('data' in envelope.result, false);
    assertEquals(envelope.report.setup, {
      cloned: ['a'],
      environmentFiles: [join(project, 'a', '.env')],
    });

    const journal = await Deno.readTextFile(
      join(root, 'state', 'journals', `${envelope.invocationId}.jsonl`),
    );

    const entries = journal
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));

    const cloned = entries
      .filter((entry) => entry.step === 'repository_clone' && entry.outcome === 'completed')
      .map((entry) => basename(entry.target));

    const environmentFiles = entries
      .filter((entry) => entry.step === 'copy_file' && entry.outcome === 'completed')
      .map((entry) => entry.target);

    assertEquals(cloned, ['a']);
    assertEquals(environmentFiles, [join(project, 'a', '.env')]);
    assertEquals(await Deno.readTextFile(join(project, 'a', '.env')), 'VALUE=a\n');
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'setup actions and creation flags are rejected before process or project writes',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });
    const project = join(root, 'project');

    try {
      await writeProject({ project, repositories: [] });

      const { options, outputs, requests } = createHarness({ root, project });
      const installationId = await register({ options, outputs });
      const beforeManifest = await Deno.readFile(join(project, 'ace.yaml'));
      const beforeCompose = await Deno.readFile(join(project, 'compose.yaml'));
      const beforeEntries = [...Deno.readDirSync(project)].map((entry) => entry.name).sort();

      for (const args of [
        ['setup', 'extra'],
        ['setup', '--create'],
        ['plan', 'setup', 'extra'],
      ]) {
        const exit = await runCli({
          ...options,
          args: [...args, '--project', installationId, '--json'],
        });

        const envelope = JSON.parse(outputs.pop()!);

        assertEquals(exit, 2);
        assertEquals(envelope.result.errors, ['arguments_invalid']);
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

    const { options, outputs } = createHarness({ root, project });
    const installationId = await register({ options, outputs });
    await git(project, ['clone', '--', remote, join(project, 'backend')]);

    const existing = new Uint8Array([0, 255, 10, 65, 61, 49, 10]);
    await Deno.writeFile(join(project, 'backend', '.env'), existing);

    const exit = await runCli({
      ...options,
      args: ['setup', '--project', installationId, '--json'],
    });

    const envelope = JSON.parse(outputs.pop()!);

    assertEquals(exit, 0);
    assertEquals(envelope.result.data.environmentFiles, []);
    assertEquals(await Deno.readFile(join(project, 'backend', '.env')), existing);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
