import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { type OperationResult, succeed } from '@/core/operation.ts';
import {
  createProcessRunner,
  type ProcessOutcome,
  type ProcessRequest,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { removeWorkspace } from '@/cli/remove.ts';
import type { Arguments } from '@/cli/arguments.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import { createRemove } from '@/workspaces/operations/remove.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';

type FakeObject = {
  kind: 'container' | 'volume' | 'network';
  id: string;
  labels: Record<string, string>;
  status?: string;
};

type FakeDocker = {
  objects: FakeObject[];
  calls: string[][];
  failVolumeRemoval: Set<string>;
  keepRunning: boolean;
  onStop?: () => Promise<void>;
};

const testRoot = '/private/tmp/ace-tests';

function outcome(exitCode: number, stdout = '', stderr = ''): OperationResult<ProcessOutcome> {
  return succeed({
    exitCode,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout,
    stderr,
    truncated: false,
  });
}

function inspection(object: FakeObject): Record<string, unknown> {
  const base = { Id: object.id, Name: object.id };

  if (object.kind === 'container') {
    return {
      ...base,
      Config: { Labels: object.labels },
      State: { Status: object.status ?? 'running', ExitCode: 0 },
    };
  }

  return { ...base, Labels: object.labels };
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
        const kind = kindOf(argv);

        const ids = fake.objects
          .filter((object) => object.kind === kind && object.labels[key] === value)
          .map((object) => object.id);

        return outcome(0, ids.map((id) => `${id}\n`).join(''));
      }

      if (argv.includes('inspect')) {
        const object = find(argv[0] as FakeObject['kind'], argv[2]);

        return object
          ? outcome(0, JSON.stringify([inspection(object)]))
          : outcome(1, '', `Error: No such object: ${argv[2]}`);
      }

      if (argv[0] === 'stop') {
        await fake.onStop?.();

        for (const id of argv.slice(1)) {
          const object = find('container', id);

          if (object && !fake.keepRunning) {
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
  project: Project;
  workspace: Workspace;
  fake: FakeDocker;
  foreignVolume: string;
  ownedVolume: string;
  cacheVolume: string;
};

async function fixture(): Promise<Fixture> {
  await Deno.mkdir(testRoot, { recursive: true });
  // The suite grants writes to /private/tmp/ace-tests only; keep every path canonical under it.
  const directory = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const primary = join(directory, 'primary');
  await Deno.mkdir(primary);
  await Deno.writeTextFile(
    join(primary, 'compose.yaml'),
    [
      'services:',
      '  web:',
      '    image: x',
      '    volumes: [records:/records, cache:/cache]',
      'volumes:',
      '  records: {}',
      '  cache: {}',
      '',
    ].join('\n'),
  );

  await Deno.writeTextFile(join(primary, 'tracked.txt'), 'original\n');

  await Deno.writeTextFile(
    join(primary, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: remove-fixture }',
      'compose: { files: [compose.yaml] }',
      'repositories:',
      '  app: { path: ., baseRef: main }',
      'defaults: { services: [web] }',
      'resources:',
      '  volumes:',
      '    records: { persistent: true }',
      '    cache: { persistent: false, purpose: cache }',
      'ports:',
      '  web: { service: web, target: 80, variable: ACE_PORT_WEB, preferred: 20000 }',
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
    projectId: 'remove-fixture',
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

  const fake: FakeDocker = {
    objects: [],
    calls: [],
    failVolumeRemoval: new Set(),
    keepRunning: false,
  };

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
        succeed(
          ComposeSchema.parse({ services: { web: {} }, volumes: { records: {}, cache: {} } }),
        ),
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
    'dev.ace.project': 'remove-fixture',
    'dev.ace.installation': installation.id,
    'dev.ace.workspace': workspace.id,
  };

  const ownedVolume = `${workspace.composeProject}_records`;
  const cacheVolume = `${workspace.composeProject}_cache`;
  const foreignVolume = `${workspace.composeProject}_foreign`;

  fake.objects.push(
    { kind: 'container', id: 'c-web', labels: owned, status: 'running' },
    { kind: 'network', id: 'n-default', labels: owned },
    {
      kind: 'volume',
      id: ownedVolume,
      labels: { ...owned, 'com.docker.compose.volume': 'records' },
    },
    { kind: 'volume', id: cacheVolume, labels: { ...owned, 'com.docker.compose.volume': 'cache' } },
    // Claims this workspace's id but another installation: not provably owned, never deleted.
    {
      kind: 'volume',
      id: foreignVolume,
      labels: { ...owned, 'dev.ace.installation': crypto.randomUUID() },
    },
    { kind: 'volume', id: 'unrelated', labels: {} },
  );

  return {
    directory,
    primary,
    state,
    installation,
    project: loaded.data,
    workspace,
    fake,
    foreignVolume,
    ownedVolume,
    cacheVolume,
  };
}

function remove(context: Fixture) {
  return createRemove({
    state: context.state,
    trace: trace(),
    runner: runner(context.fake),
    signal: new AbortController().signal,
  });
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

async function registryOf(context: Fixture) {
  const registry = await context.state.read();
  assert(registry.success);

  return registry.data;
}

Deno.test(
  'remove refuses owned persistent data without --delete-data before any mutation',
  async () => {
    const context = await fixture();

    try {
      const before = await registryOf(context);

      const result = await remove(context).execute({
        installation: context.installation,
        project: context.project,
        name: 'feature',
        deleteData: false,
        discardSource: false,
      });

      assertEquals(result, { success: false, errors: ['data_deletion_not_authorized'] });
      assertEquals(mutations(context.fake), []);
      assertEquals(await registryOf(context), before);
      assert(await exists(join(context.workspace.root, 'tracked.txt')));

      assertEquals(
        context.fake.objects.map((object) => object.id),
        [
          'c-web',
          'n-default',
          context.ownedVolume,
          context.cacheVolume,
          context.foreignVolume,
          'unrelated',
        ],
      );
    } finally {
      await Deno.remove(context.directory, { recursive: true });
    }
  },
);

Deno.test('remove refuses dirty and untracked source without --discard-source', async () => {
  const context = await fixture();

  try {
    const { root } = context.workspace;
    await Deno.writeTextFile(join(root, 'tracked.txt'), 'modified\n');
    await Deno.writeTextFile(join(root, 'untracked.txt'), 'user work\n');
    const before = await registryOf(context);

    const result = await remove(context).execute({
      installation: context.installation,
      project: context.project,
      name: 'feature',
      deleteData: true,
      discardSource: false,
    });

    assertEquals(result, { success: false, errors: ['workspace_dirty'] });
    assertEquals(mutations(context.fake), []);
    assertEquals(await registryOf(context), before);
    assertEquals(await Deno.readTextFile(join(root, 'tracked.txt')), 'modified\n');
    assertEquals(await Deno.readTextFile(join(root, 'untracked.txt')), 'user work\n');
    assert(context.fake.objects.some((object) => object.id === context.foreignVolume));
  } finally {
    await Deno.remove(context.directory, { recursive: true });
  }
});

Deno.test('remove refuses default, missing and forged-marker workspaces', async () => {
  const context = await fixture();

  try {
    const input = {
      installation: context.installation,
      project: context.project,
      deleteData: true,
      discardSource: true,
    };

    assertEquals(await remove(context).execute({ ...input, name: 'default' }), {
      success: false,
      errors: ['workspace_default_protected'],
    });

    assertEquals(await remove(context).execute({ ...input, name: '' }), {
      success: false,
      errors: ['arguments_invalid'],
    });

    assertEquals(await remove(context).execute({ ...input, name: 'absent' }), {
      success: false,
      errors: ['workspace_not_found'],
    });

    const marker = join(context.workspace.root, '.ace', 'workspace.json');

    await Deno.writeTextFile(
      marker,
      JSON.stringify({
        schemaVersion: 1,
        installationId: context.installation.id,
        workspaceId: crypto.randomUUID(),
      }),
    );

    assertEquals(await remove(context).execute({ ...input, name: 'feature' }), {
      success: false,
      errors: ['resource_ownership_unknown'],
    });

    assertEquals(mutations(context.fake), []);
    assert(await exists(join(context.workspace.root, 'tracked.txt')));
  } finally {
    await Deno.remove(context.directory, { recursive: true });
  }
});

Deno.test(
  'remove deletes exactly the owned inventory and preserves branch, primary and foreign resources',
  async () => {
    const context = await fixture();

    try {
      const { root } = context.workspace;
      await Deno.writeTextFile(join(root, 'untracked.txt'), 'discard me\n');

      const result = await remove(context).execute({
        installation: context.installation,
        project: context.project,
        name: 'feature',
        deleteData: true,
        discardSource: true,
      });

      assert(result.success, result.success ? '' : result.errors.join(','));
      assertEquals(result.data.workspaceId, context.workspace.id);

      assertEquals(mutations(context.fake), [
        ['stop', 'c-web'],
        ['rm', 'c-web'],
        ['network', 'rm', 'n-default'],
        ['volume', 'rm', context.ownedVolume],
        ['volume', 'rm', context.cacheVolume],
      ]);

      assert(!context.fake.calls.some((argv) => argv.includes('prune') || argv.includes('-v')));

      assertEquals(
        context.fake.objects.map((object) => object.id),
        [context.foreignVolume, 'unrelated'],
      );

      assertEquals(await exists(root), false);
      assertEquals(
        (await git(context.primary, ['show-ref', '--verify', 'refs/heads/feature'])) !== '',
        true,
      );

      assertEquals(await Deno.readTextFile(join(context.primary, 'tracked.txt')), 'original\n');
      assertEquals(await git(context.primary, ['status', '--porcelain']), '');

      const registry = await registryOf(context);
      assertEquals(registry.workspaces[context.workspace.id], undefined);
      assertEquals(
        registry.reservations.filter((entry) => entry.workspaceId === context.workspace.id),
        [],
      );
    } finally {
      await Deno.remove(context.directory, { recursive: true });
    }
  },
);

Deno.test(
  'a failed in-use volume deletion keeps record and reservations; retry succeeds and releases them',
  async () => {
    const context = await fixture();

    try {
      const input = {
        installation: context.installation,
        project: context.project,
        name: 'feature',
        deleteData: true,
        discardSource: false,
      };

      const reserved = (await registryOf(context)).reservations.filter(
        (entry) => entry.workspaceId === context.workspace.id,
      );

      assertEquals(
        reserved.map((entry) => entry.port),
        [20000],
      );

      context.fake.failVolumeRemoval.add(context.ownedVolume);
      const failedTrace = trace();

      const failed = await createRemove({
        state: context.state,
        trace: failedTrace,
        runner: runner(context.fake),
        signal: new AbortController().signal,
      }).execute(input);

      assertEquals(failed, { success: false, errors: ['cleanup_incomplete'] });
      assertEquals(failedTrace.report.residual, [{ kind: 'volume', id: context.ownedVolume }]);

      const kept = await registryOf(context);
      const record = kept.workspaces[context.workspace.id];
      assertEquals(record.state, 'failed');
      assertEquals(
        kept.reservations.filter((entry) => entry.workspaceId === context.workspace.id),
        reserved,
      );

      assertEquals(
        record.resources
          .filter((resource) => resource.state !== 'removed')
          .map((resource) => [resource.kind, resource.id, resource.persistent]),
        [['volume', context.ownedVolume, true]],
      );

      assert(context.fake.objects.some((object) => object.id === context.ownedVolume));
      assertEquals(await exists(context.workspace.root), false);

      context.fake.failVolumeRemoval.clear();
      context.fake.calls = [];
      const retried = await remove(context).execute(input);

      assert(retried.success, retried.success ? '' : retried.errors.join(','));
      assertEquals(mutations(context.fake), [['volume', 'rm', context.ownedVolume]]);

      const released = await registryOf(context);
      assertEquals(released.workspaces[context.workspace.id], undefined);
      assertEquals(released.reservations, []);

      assertEquals(
        context.fake.objects.map((object) => object.id),
        [context.foreignVolume, 'unrelated'],
      );
    } finally {
      await Deno.remove(context.directory, { recursive: true });
    }
  },
);

Deno.test('remove aborts before deletion when containers do not stop', async () => {
  const context = await fixture();

  try {
    context.fake.keepRunning = true;

    const result = await remove(context).execute({
      installation: context.installation,
      project: context.project,
      name: 'feature',
      deleteData: true,
      discardSource: true,
    });

    assertEquals(result, { success: false, errors: ['workspace_not_stopped'] });
    assertEquals(mutations(context.fake), [['stop', 'c-web']]);
    assertEquals((await registryOf(context)).workspaces[context.workspace.id].state, 'ready');
    assert(await exists(join(context.workspace.root, 'tracked.txt')));
  } finally {
    await Deno.remove(context.directory, { recursive: true });
  }
});

Deno.test('remove rechecks source after stopping and refuses newly dirty source', async () => {
  const context = await fixture();

  try {
    context.fake.onStop = () =>
      Deno.writeTextFile(join(context.workspace.root, 'written-on-shutdown.txt'), 'late\n');

    const result = await remove(context).execute({
      installation: context.installation,
      project: context.project,
      name: 'feature',
      deleteData: true,
      discardSource: false,
    });

    assertEquals(result, { success: false, errors: ['workspace_dirty'] });
    assertEquals(mutations(context.fake), [['stop', 'c-web']]);
    assertEquals(
      await Deno.readTextFile(join(context.workspace.root, 'written-on-shutdown.txt')),
      'late\n',
    );

    assert((await registryOf(context)).workspaces[context.workspace.id]);
  } finally {
    await Deno.remove(context.directory, { recursive: true });
  }
});

function argumentsOf(command: string[], flags: Record<string, unknown> = {}): Arguments {
  return {
    command,
    forwarded: [],
    services: [],
    branches: {},
    profiles: [],
    offline: false,
    print: false,
    follow: false,
    json: true,
    quiet: false,
    help: false,
    ...flags,
  } as Arguments;
}

Deno.test(
  'the remove handler requires an explicit name and confirmation and passes flags through',
  async () => {
    const context = await fixture();

    try {
      const call = (input: Arguments) =>
        removeWorkspace({
          input,
          installation: context.installation,
          state: context.state,
          trace: trace(),
          runner: runner(context.fake),
          signal: new AbortController().signal,
        });

      assertEquals(await call(argumentsOf(['workspace', 'remove'], { yes: true })), {
        success: false,
        errors: ['arguments_invalid'],
      });

      // The name is positional like create; -w (and so any inferred selection) is not accepted.
      assertEquals(
        await call(argumentsOf(['workspace', 'remove'], { yes: true, workspace: 'feature' })),
        {
          success: false,
          errors: ['arguments_invalid'],
        },
      );

      assertEquals(await call(argumentsOf(['workspace', 'remove', 'feature'])), {
        success: false,
        errors: ['confirmation_required'],
      });

      // --yes implies neither --delete-data nor --discard-source.
      assertEquals(await call(argumentsOf(['workspace', 'remove', 'feature'], { yes: true })), {
        success: false,
        errors: ['data_deletion_not_authorized'],
      });

      const removed = await call(
        argumentsOf(['workspace', 'remove', 'feature'], { yes: true, 'delete-data': true }),
      );

      assert(removed.success, removed.success ? '' : removed.errors.join(','));
      assertEquals((await registryOf(context)).workspaces[context.workspace.id], undefined);
    } finally {
      await Deno.remove(context.directory, { recursive: true });
    }
  },
);
