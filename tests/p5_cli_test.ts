import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { parseArguments } from '@/cli/arguments.ts';
import { exitCode, renderEnvelope } from '@/cli/output.ts';
import { runCli } from '@/cli/run.ts';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';

type FakeObject = {
  kind: 'container' | 'volume' | 'network';
  id: string;
  labels: Record<string, string>;
  status?: string;
};

type FakeDocker = { objects: FakeObject[]; calls: string[][]; failVolumeRemoval: Set<string> };

const testRoot = '/private/tmp/ace-tests';

function outcome(code: number, stdout = '', stderr = ''): OperationResult<ProcessOutcome> {
  return succeed({
    exitCode: code,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr,
    truncated: false,
  });
}

function kindOf(argv: string[]): FakeObject['kind'] {
  return argv[0] === 'volume' || argv[0] === 'network' ? argv[0] : 'container';
}

// Only the Docker process boundary is faked; git subprocesses run for real.
function runner(fake: FakeDocker): ProcessRunner {
  const real = createProcessRunner();

  return {
    async run(request: ProcessRequest) {
      if (request.executable !== 'docker') {
        return real.run(request);
      }

      const { argv } = request;
      fake.calls.push(argv);

      const find = (kind: FakeObject['kind'], id: string) =>
        fake.objects.find((object) => object.kind === kind && object.id === id);

      if (argv.includes('ls') || argv[0] === 'ps') {
        const label = argv[argv.indexOf('--filter') + 1].replace(/^label=/, '');
        const [key, value] = label.split('=');

        const ids = fake.objects
          .filter((object) => object.kind === kindOf(argv) && object.labels[key] === value)
          .map((object) => object.id);

        return outcome(0, ids.map((id) => `${id}\n`).join(''));
      }

      if (argv.includes('inspect')) {
        const object = find(argv[0] as FakeObject['kind'], argv[2]);

        if (!object) {
          return outcome(1, '', `Error: No such object: ${argv[2]}`);
        }

        const base = { Id: object.id, Name: object.id };

        const inspected =
          object.kind === 'container'
            ? {
                ...base,
                Config: { Labels: object.labels },
                State: { Status: object.status ?? 'running', ExitCode: 0 },
              }
            : { ...base, Labels: object.labels };

        return outcome(0, JSON.stringify([inspected]));
      }

      if (argv[0] === 'stop') {
        for (const id of argv.slice(1)) {
          const object = find('container', id);

          if (object) {
            object.status = 'exited';
          }
        }

        return outcome(0);
      }

      if (argv[0] === 'rm' || argv[1] === 'rm') {
        const kind = kindOf(argv);
        const id = argv[argv.length - 1];

        if (kind === 'volume' && fake.failVolumeRemoval.has(id)) {
          return outcome(1, '', `Error response from daemon: remove ${id}: volume is in use`);
        }

        const index = fake.objects.findIndex((object) => object.kind === kind && object.id === id);

        if (index >= 0) {
          fake.objects.splice(index, 1);
        }

        return outcome(0, `${id}\n`);
      }

      return outcome(1, '', 'unsupported fake docker call');
    },
  };
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await new Deno.Command('git', { args, cwd }).output();

  if (!result.success) {
    throw new Error(new TextDecoder().decode(result.stderr));
  }

  return new TextDecoder().decode(result.stdout).trim();
}

function trace(): Trace {
  return {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };
}

type Fixture = {
  directory: string;
  primary: string;
  state: State;
  installation: Installation;
  workspace: Workspace;
  fake: FakeDocker;
  ownedVolume: string;
};

// A registered installation with a created `feature` workspace that owns a persistent volume.
async function fixture(): Promise<Fixture> {
  await Deno.mkdir(testRoot, { recursive: true });
  const directory = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const primary = join(directory, 'primary');
  await Deno.mkdir(primary);

  await Deno.writeTextFile(
    join(primary, 'compose.yaml'),
    ['services:', '  web:', '    image: x', '    volumes: [records:/records]', 'volumes:']
      .concat(['  records: {}', ''])
      .join('\n'),
  );

  await Deno.writeTextFile(join(primary, 'tracked.txt'), 'original\n');

  await Deno.writeTextFile(
    join(primary, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: p5-cli-fixture }',
      'compose: { files: [compose.yaml] }',
      'repositories:',
      '  app: { path: ., baseRef: main }',
      'defaults: { services: [web] }',
      'resources:',
      '  volumes:',
      '    records: { persistent: true }',
    ].join('\n'),
  );

  await git(primary, ['init', '--initial-branch=main']);
  await git(primary, ['config', 'user.email', 'fixture@example.test']);
  await git(primary, ['config', 'user.name', 'Fixture']);
  await git(primary, ['add', '.']);
  await git(primary, ['commit', '-m', 'fixture']);

  const loaded = await loadProject(join(primary, 'ace.yaml'));
  assert(loaded.success, loaded.success ? '' : loaded.errors.join(','));
  const state = createState(join(directory, 'state'));
  await Deno.mkdir(state.directory, { recursive: true });

  const installation: Installation = {
    id: crypto.randomUUID(),
    projectId: 'p5-cli-fixture',
    primaryManifest: join(primary, 'ace.yaml'),
    primaryRoot: primary,
    registeredAt: new Date().toISOString(),
  };

  await state.update(crypto.randomUUID(), (registry) => {
    Object.assign(registry, {
      installations: { ...registry.installations, [installation.id]: installation },
    });

    return succeed(undefined);
  });

  const createTrace = trace();

  const created = await createCreate({
    state,
    trace: createTrace,
    source: createSourceMaterializer({
      state,
      trace: createTrace,
      runner: createProcessRunner(),
      signal: new AbortController().signal,
    }),
    inspectHost: () => Promise.resolve(succeed({ daemonId: 'local', local: true, bindings: [] })),
    normalize: () =>
      Promise.resolve(
        succeed(ComposeSchema.parse({ services: { web: {} }, volumes: { records: {} } })),
      ),
    available: () => Promise.resolve(true),
  }).execute({
    installation,
    project: loaded.data,
    name: 'feature',
    root: join(directory, 'feature'),
    branches: { app: 'feature' },
  });

  assert(created.success, created.success ? '' : created.errors.join(','));
  const workspace = created.data;

  const owned = {
    'dev.ace.managed': 'true',
    'dev.ace.project': 'p5-cli-fixture',
    'dev.ace.installation': installation.id,
    'dev.ace.workspace': workspace.id,
  };

  const ownedVolume = `${workspace.composeProject}_records`;

  const fake: FakeDocker = {
    objects: [
      { kind: 'container', id: 'c-web', labels: owned, status: 'running' },
      {
        kind: 'volume',
        id: ownedVolume,
        labels: { ...owned, 'com.docker.compose.volume': 'records' },
      },
    ],
    calls: [],
    failVolumeRemoval: new Set(),
  };

  return { directory, primary, state, installation, workspace, fake, ownedVolume };
}

type Invocation = { code: number; lines: string[]; envelope: Record<string, unknown> };

// Runs the public CLI with --json and returns its exit code and the parsed stdout envelope.
async function ace(context: Fixture, args: string[]): Promise<Invocation> {
  let output = '';

  const code = await runCli({
    args: [...args, '--json', '--quiet'],
    cwd: context.primary,
    environment: {},
    stateDirectory: context.state.directory,
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
    runner: runner(context.fake),
  });

  const lines = output.split('\n').filter(Boolean);

  return { code, lines, envelope: JSON.parse(lines[0]) };
}

function mutations(fake: FakeDocker): string[][] {
  return fake.calls.filter((argv) => argv[0] === 'stop' || argv.includes('rm'));
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

async function withFixture(test: (context: Fixture) => Promise<void>) {
  const context = await fixture();

  try {
    await test(context);
  } finally {
    await Deno.remove(context.directory, { recursive: true });
  }
}

Deno.test('ace workspace remove --yes never implies --delete-data', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'feature',
      '--yes',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.operation, 'Workspaces.Remove');
    assertEquals(envelope.result, { success: false, errors: ['data_deletion_not_authorized'] });
    assertEquals(code, 2);
    assertEquals(mutations(context.fake), []);
  }),
);

Deno.test('ace workspace remove --yes --delete-data never implies --discard-source', () =>
  withFixture(async (context) => {
    await Deno.writeTextFile(join(context.workspace.root, 'untracked.txt'), 'user work\n');

    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'feature',
      '--delete-data',
      '--yes',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['workspace_dirty'] });
    assertEquals(code, 3);
    assertEquals(mutations(context.fake), []);
    assert(await exists(join(context.workspace.root, 'untracked.txt')));
  }),
);

Deno.test('ace workspace remove with every authorization removes the workspace', () =>
  withFixture(async (context) => {
    await Deno.writeTextFile(join(context.workspace.root, 'untracked.txt'), 'user work\n');

    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'feature',
      '--delete-data',
      '--discard-source',
      '--yes',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.operation, 'Workspaces.Remove');
    assertEquals((envelope.result as { success: boolean }).success, true);
    assertEquals(envelope.workspace, 'feature');
    assertEquals(envelope.installationId, context.installation.id);
    assertEquals(code, 0);
    assert(!context.fake.objects.some((object) => object.id === context.ownedVolume));
  }),
);

Deno.test('ace workspace remove exits 6 with cleanup_incomplete when a volume survives', () =>
  withFixture(async (context) => {
    context.fake.failVolumeRemoval.add(context.ownedVolume);

    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'feature',
      '--delete-data',
      '--yes',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['cleanup_incomplete'] });
    assertEquals(code, 6);
  }),
);

Deno.test('ace workspace remove without --yes in --json refuses before any mutation', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'feature',
      '--delete-data',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['confirmation_required'] });
    assert(code !== 0);
    assertEquals(context.fake.calls, []);
  }),
);

Deno.test('ace workspace remove refuses the default workspace', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, [
      'workspace',
      'remove',
      'default',
      '--delete-data',
      '--yes',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['workspace_default_protected'] });
    assertEquals(code, 3);
    assertEquals(context.fake.calls, []);
  }),
);

Deno.test('ace recover refuses --resume and --rollback together', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, [
      'recover',
      '--workspace',
      'feature',
      '--resume',
      '--rollback',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['arguments_invalid'] });
    assertEquals(code, 2);
    assertEquals(context.fake.calls, []);
  }),
);

Deno.test('ace recover needs an explicit --workspace', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, ['recover', '--resume']);

    assertEquals(lines.length, 1);
    assertEquals(envelope.result, { success: false, errors: ['arguments_invalid'] });
    assertEquals(code, 2);
  }),
);

Deno.test('ace recover --workspace reports through one Workspaces.Recover envelope', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, ['recover', '--workspace', 'feature']);

    assertEquals(lines.length, 1);
    assertEquals(envelope.operation, 'Workspaces.Recover');
    assertEquals(envelope.workspace, 'feature');
    assertEquals((envelope.result as { success: boolean }).success, true, JSON.stringify(envelope));
    assertEquals(code, 0);
  }),
);

Deno.test('ace doctor prints one Diagnostics.Doctor envelope', () =>
  withFixture(async (context) => {
    const { code, lines, envelope } = await ace(context, ['doctor']);

    assertEquals(lines.length, 1);
    assertEquals(envelope.operation, 'Diagnostics.Doctor');
    assertEquals((envelope.result as { success: boolean }).success, true, JSON.stringify(envelope));
    assertEquals(code, 0);
    assertEquals(mutations(context.fake), []);
  }),
);

Deno.test('ace workspace refresh routes to one Workspaces.Refresh envelope', () =>
  withFixture(async (context) => {
    const { lines, envelope } = await ace(context, [
      'workspace',
      'refresh',
      'feature',
      '--reallocate-ports',
    ]);

    assertEquals(lines.length, 1);
    assertEquals(envelope.operation, 'Workspaces.Refresh');
    assertEquals(envelope.workspace, 'feature');
    assert(!(envelope.result as { errors: string[] }).errors.includes('arguments_invalid'));
    assertEquals(mutations(context.fake), []);
  }),
);

Deno.test('P5 flags are only accepted by the command that owns them', () =>
  withFixture(async (context) => {
    const misplaced = [
      ['stack', 'status', '--delete-data'],
      ['stack', 'status', '--discard-source'],
      ['stack', 'status', '--reallocate-ports'],
      ['stack', 'status', '--resume'],
      ['workspace', 'remove', 'feature', '--rollback', '--yes'],
      ['doctor', 'extra'],
    ];

    for (const args of misplaced) {
      const { code, lines, envelope } = await ace(context, args);

      assertEquals(lines.length, 1, args.join(' '));
      assertEquals(
        envelope.result,
        { success: false, errors: ['arguments_invalid'] },
        args.join(' '),
      );

      assertEquals(code, 2, args.join(' '));
    }

    assertEquals(mutations(context.fake), []);
  }),
);

Deno.test('the parser exposes P5 flags under the kebab-case keys the handlers read', () => {
  const parsed = parseArguments([
    'workspace',
    'remove',
    'x',
    '--delete-data',
    '--discard-source',
    '--reallocate-ports',
    '--resume',
    '--rollback',
  ]);

  assert(parsed.success);

  const flags = parsed.data as unknown as Record<string, unknown>;

  assertEquals(
    [
      flags['delete-data'],
      flags['discard-source'],
      flags['reallocate-ports'],
      flags.resume,
      flags.rollback,
      flags.yes,
    ],
    [true, true, true, true, true, false],
  );
});

Deno.test('P5 error ids have CLI prose and the contracted exit codes', () => {
  const ids = [
    'cleanup_incomplete',
    'confirmation_required',
    'data_deletion_not_authorized',
    'foreign_volumes_present',
    'lock_foreign_host:other-host',
    'workspace_default_protected',
    'workspace_dirty',
    'workspace_is_default',
    'workspace_not_ready',
    'workspace_not_stopped',
    'workspace_running',
  ];

  const fallback = 'Check the project definition and selected operation.';

  for (const id of ids) {
    const rendered = renderEnvelope(
      {
        schemaVersion: 1,
        invocationId: 'invocation',
        projectId: null,
        installationId: null,
        workspace: null,
        operation: 'Workspaces.Remove',
        result: fail(id),
        report: {},
      },
      false,
    );

    assert(rendered.startsWith(`${id}: `), rendered);
    assert(!rendered.includes(fallback), `${id} has no prose`);
  }

  assertEquals(
    [
      exitCode(fail('cleanup_incomplete')),
      exitCode(fail('data_deletion_not_authorized')),
      exitCode(fail('arguments_invalid')),
    ],
    [6, 2, 2],
  );
});

Deno.test('help lists the P5 commands', async () => {
  let output = '';

  await runCli({
    args: ['help'],
    cwd: testRoot,
    environment: {},
    stateDirectory: join(testRoot, 'unused-state'),
    stdout: (text) => {
      output += text;
    },
    stderr: () => {},
  });

  for (const line of [
    'ace workspace remove <name> [--delete-data] [--discard-source] [--yes]',
    'ace workspace refresh <name> [--reallocate-ports] [--yes]',
    'ace recover --workspace <name> [--resume | --rollback] [--allow-destructive]',
    'ace doctor',
  ]) {
    assert(output.includes(line), line);
  }
});
