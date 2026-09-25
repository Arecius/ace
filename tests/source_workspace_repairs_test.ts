import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { createGit } from '@/infrastructure/git.ts';
import { createProcessRunner } from '@/infrastructure/process.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Workspace } from '@/workspaces/schemas.ts';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command('git', {
    cwd,
    args,
    env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).output();

  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));

  return new TextDecoder().decode(result.stdout).trim();
}

async function symlink(target: string, path: string): Promise<void> {
  const result = await new Deno.Command('/bin/ln', { args: ['-s', target, path] }).output();
  assertEquals(result.code, 0);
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

async function withFixture(
  run: (context: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  options: { git?: boolean; bare?: boolean; destination?: string; directorySource?: boolean } = {},
): Promise<void> {
  await Deno.mkdir('/private/tmp/ace-tests', { recursive: true });

  const directory = await Deno.makeTempDir({
    dir: '/private/tmp/ace-tests',
    prefix: 'source-repairs-',
  });

  try {
    await run(await fixture(directory, options));
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function fixture(
  directory: string,
  {
    git: repository = false,
    bare = false,
    destination = '.env',
    directorySource = false,
  }: {
    git?: boolean;
    bare?: boolean;
    destination?: string;
    directorySource?: boolean;
  },
) {
  let primary = join(directory, 'primary');
  await Deno.mkdir(primary);
  await Deno.writeTextFile(
    join(primary, 'ace.yaml'),
    JSON.stringify({
      schemaVersion: 1,
      project: { id: 'source-repairs' },
      compose: { files: ['compose.yaml'] },
      repositories: repository
        ? {
            app: {
              path: '.',
              baseRef: 'main',
              environmentFiles: [
                { source: directorySource ? 'envdir' : '.env.example', destination },
              ],
            },
          }
        : {},
      services: { web: { repositories: repository ? ['app'] : [] } },
      defaults: { services: ['web'] },
      ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB' } },
    }),
  );

  await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(join(primary, '.env.example'), 'VALUE=fixture\n');

  if (directorySource) {
    await Deno.mkdir(join(primary, 'envdir'));
    await Deno.writeTextFile(join(primary, 'envdir', 'file'), 'fixture');
  }

  if (repository) {
    await git(primary, 'init', '--initial-branch=main');
    await git(primary, 'add', '.');
    const tree = await git(primary, 'write-tree');

    const commit = await git(
      primary,
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit-tree',
      tree,
      '-m',
      'fixture',
    );

    await git(primary, 'update-ref', 'refs/heads/main', commit);
  }

  const common = join(directory, 'common.git');

  if (bare) {
    await git(directory, 'clone', '--bare', primary, common);
    primary = join(directory, 'linked-primary');
    await git(directory, '--git-dir', common, 'worktree', 'add', primary, 'main');
  }

  const state = createState(join(directory, 'state'));

  const registered = await createRegister({ state, trace: trace() }).execute({
    manifestPath: join(primary, 'ace.yaml'),
  });

  const loaded = await loadProject(join(primary, 'ace.yaml'));
  const registry = await state.read();
  assert(registered.success && loaded.success && registry.success);
  const project = loaded.data;

  const input = {
    installation: registry.data.installations[registered.data.installationId],
    project,
    name: 'feature',
    root: join(directory, 'feature'),
  };

  const model = () => succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } }));

  const operation = ({
    controller = new AbortController(),
    sourceState = state,
    normalize = async () => model(),
  }: {
    controller?: AbortController;
    sourceState?: State;
    normalize?: (
      definition: typeof input.project,
      workspace: Workspace,
    ) => Promise<ReturnType<typeof model>>;
  } = {}) => {
    const runTrace = trace();

    const source = createSourceMaterializer({
      state: sourceState,
      trace: runTrace,
      runner: createProcessRunner(),
      signal: controller.signal,
    });

    const create = createCreate({
      state,
      trace: runTrace,
      source,
      normalize,
      available: async () => true,
      inspectHost: async () => succeed({ daemonId: 'fixture', local: true, bindings: [] }),
    });

    return { create, runTrace };
  };

  const snapshot = async () => {
    const result = await state.read();
    assert(result.success);

    return result.data;
  };

  return { directory, primary, common, state, input, operation, snapshot, model };
}

Deno.test(
  'repair: bare-backed primary and new worktrees retain functional Git status',
  async () => {
    await withFixture(
      async ({ primary, common, input, operation }) => {
        assertEquals(await git(primary, 'status', '--porcelain=v1'), '');
        const created = await operation().create.execute(input);
        assert(created.success);
        assertEquals(await git(primary, 'status', '--porcelain=v1'), '');
        assertEquals(await git(input.root, 'status', '--porcelain=v1'), '');
        assertEquals(await git(common, 'rev-parse', '--is-bare-repository'), 'true');
      },
      { git: true, bare: true },
    );
  },
);

Deno.test('repair: retargeted ace-exclude fails closed and preserves outside bytes', async () => {
  await withFixture(
    async ({ directory, input, operation, snapshot }) => {
      const first = await operation().create.execute(input);
      assert(first.success);
      const gitDirectory = await git(input.root, 'rev-parse', '--absolute-git-dir');
      const outside = join(directory, 'outside');
      await Deno.writeTextFile(outside, 'user-sentinel\n');
      await Deno.remove(join(gitDirectory, 'ace-exclude'));
      await symlink(outside, join(gitDirectory, 'ace-exclude'));

      // Direct adapter coverage does not depend on the separate empty-expansion repair.
      const result = await createGit({
        runner: createProcessRunner(),
        signal: new AbortController().signal,
      }).exclude(input.root, '.ace/workspace.json');

      assertEquals(await Deno.readTextFile(outside), 'user-sentinel\n');
      assertEquals(result.errors, ['source_path_invalid']);
      const expanded = await operation().create.execute({ ...input, expand: true });
      assertEquals(expanded.errors, ['source_path_invalid']);
      const saved = Object.values((await snapshot()).workspaces)[0];
      assertEquals(saved.resources, first.data.resources);
      assertEquals(saved.repositories, first.data.repositories);
    },
    { git: true },
  );
});

for (const newline of ['\n', '\r', '\r\n']) {
  Deno.test(
    `repair: copy destination ${JSON.stringify(newline)} cannot inject ignore rules`,
    async () => {
      await withFixture(
        async ({ input, operation, snapshot }) => {
          const result = await operation().create.execute(input);
          assertEquals(result.errors, ['source_path_invalid']);
          await assertRejects(() => Deno.lstat(input.root), Deno.errors.NotFound);
          assertEquals(Object.values((await snapshot()).workspaces)[0].resources, []);
        },
        { git: true, destination: `.env${newline}secrets.txt` },
      );
    },
  );
}

Deno.test(
  'repair: failed directory materialization persists retained files and provenance',
  async () => {
    await withFixture(async ({ primary, input, operation, snapshot, model }) => {
      let calls = 0;

      const { create, runTrace } = operation({
        normalize: async () => {
          calls += 1;

          if (calls === 2) {
            await Deno.remove(join(primary, 'compose.yaml'));
          }

          return model();
        },
      });

      assertEquals((await create.execute(input)).errors, ['source_missing']);
      const registry = await snapshot();
      const saved = Object.values(registry.workspaces)[0];
      assertEquals(saved.state, 'failed');
      assertEquals(
        saved.resources.map(({ id, createdByOperation }) => ({ id, createdByOperation })),
        [
          { id: input.root, createdByOperation: runTrace.invocationId },
          { id: join(input.root, 'ace.yaml'), createdByOperation: runTrace.invocationId },
        ],
      );

      assertEquals(registry.reservations.length, 1);
      assertEquals(
        await Deno.readTextFile(join(input.root, 'ace.yaml')),
        await Deno.readTextFile(join(primary, 'ace.yaml')),
      );
    });
  },
);

Deno.test(
  'repair: failed Git materialization persists the retained repository and worktree',
  async () => {
    await withFixture(
      async ({ primary, input, operation, snapshot }) => {
        const { create, runTrace } = operation();
        assertEquals((await create.execute(input)).errors, ['source_missing']);
        const saved = Object.values((await snapshot()).workspaces)[0];
        assertEquals(saved.state, 'failed');
        assertEquals(saved.repositories.app, {
          primaryPath: primary,
          workspacePath: input.root,
          branch: 'ace/feature',
          baseCommit: await git(primary, 'rev-parse', 'HEAD'),
        });

        assertEquals(saved.resources, [
          {
            kind: 'worktree',
            id: input.root,
            ownership: 'workspace',
            persistent: false,
            createdByOperation: runTrace.invocationId,
            state: 'present',
          },
        ]);
      },
      { git: true, directorySource: true },
    );
  },
);

Deno.test(
  'repair: no-missing-repository expansion preserves tracked definitions and provenance',
  async () => {
    await withFixture(
      async ({ input, operation }) => {
        const first = await operation().create.execute(input);
        assert(first.success);
        const before = await Deno.readTextFile(join(input.root, 'ace.yaml'));
        const expanded = await operation().create.execute({ ...input, expand: true });
        assert(expanded.success);
        assertEquals(expanded.data.resources, first.data.resources);
        assertEquals(expanded.data.repositories, first.data.repositories);
        assertEquals(await Deno.readTextFile(join(input.root, 'ace.yaml')), before);
      },
      { git: true },
    );
  },
);

for (const stop of [
  'before-source',
  'root-intent',
  'copy-intent',
  'copy-completed',
  'marker-intent',
]) {
  Deno.test(
    `repair: directory cancellation at ${stop} retains only completed inventory`,
    async () => {
      await withFixture(async ({ state, input, operation, snapshot, model }) => {
        const controller = new AbortController();

        const sourceState: State = {
          ...state,
          journal: async (...args) => {
            await state.journal(...args);
            const [, step, target, outcome] = args;

            if (
              (stop === 'root-intent' &&
                step === 'create_workspace_root' &&
                outcome === 'intent') ||
              (stop === 'copy-intent' && step === 'copy_file' && outcome === 'intent') ||
              (stop === 'copy-completed' &&
                target === join(input.root, 'ace.yaml') &&
                outcome === 'completed') ||
              (stop === 'marker-intent' && step === 'write_marker' && outcome === 'intent')
            ) {
              controller.abort();
            }
          },
        };

        let calls = 0;

        const { create, runTrace } = operation({
          controller,
          sourceState,
          normalize: async () => {
            calls += 1;

            if (stop === 'before-source' && calls === 2) {
              controller.abort();
            }

            return model();
          },
        });

        assertEquals((await create.execute(input)).errors, ['operation_cancelled']);
        const saved = Object.values((await snapshot()).workspaces)[0];
        const expected = stop === 'before-source' || stop === 'root-intent' ? [] : [input.root];

        if (stop === 'copy-completed' || stop === 'marker-intent') {
          expected.push(join(input.root, 'ace.yaml'));
        }

        if (stop === 'marker-intent') {
          expected.push(join(input.root, 'compose.yaml'));
        }

        assertEquals(
          saved.resources.map(({ id }) => id),
          expected,
        );

        assertEquals(
          saved.resources.map(({ createdByOperation }) => createdByOperation),
          expected.map(() => runTrace.invocationId),
        );

        assertEquals(saved.state, 'failed');
        await assertRejects(() => Deno.lstat(join(input.root, '.ace')), Deno.errors.NotFound);
      });
    },
  );
}

Deno.test(
  'repair: concurrent parent-child reservations recheck overlap under registry lock',
  async () => {
    await withFixture(async ({ directory, input, operation, snapshot, model }) => {
      let arrivals = 0;
      let release!: () => void;

      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });

      const seen = new Set<string>();

      const normalize = async (_project: typeof input.project, workspace: Workspace) => {
        if (!seen.has(workspace.name)) {
          seen.add(workspace.name);
          arrivals += 1;

          if (arrivals === 2) {
            release();
          }

          await barrier;
        }

        return model();
      };

      const results = await Promise.all([
        operation({ normalize }).create.execute({
          ...input,
          name: 'parent',
          root: join(directory, 'parent'),
        }),
        operation({ normalize }).create.execute({
          ...input,
          name: 'child',
          root: join(directory, 'parent', 'child'),
        }),
      ]);

      assertEquals(results.filter(({ success }) => success).length, 1);
      assertEquals(
        results.filter(({ success }) => !success).map(({ errors }) => errors),
        [['workspace_root_invalid']],
      );

      assertEquals(
        Object.values((await snapshot()).workspaces).map(({ state: status }) => status),
        ['ready'],
      );
    });
  },
);

Deno.test(
  'repair: cancellation after marker-directory creation inventories that directory',
  async () => {
    await withFixture(async ({ input, operation, snapshot }) => {
      const controller = new AbortController();
      const { mkdir } = Deno;
      const markerDirectory = join(input.root, '.ace');
      const { create, runTrace } = operation({ controller });
      Deno.mkdir = async (path, options) => {
        await mkdir(path, options);

        if (String(path) === markerDirectory) {
          controller.abort();
        }
      };

      try {
        assertEquals((await create.execute(input)).errors, ['operation_cancelled']);
      } finally {
        Deno.mkdir = mkdir;
      }

      const saved = Object.values((await snapshot()).workspaces)[0];
      assertEquals(
        saved.resources.map(({ id }) => id),
        [
          input.root,
          join(input.root, 'ace.yaml'),
          join(input.root, 'compose.yaml'),
          markerDirectory,
        ],
      );

      assertEquals(
        saved.resources.map(({ createdByOperation }) => createdByOperation),
        Array(4).fill(runTrace.invocationId),
      );

      await assertRejects(
        () => Deno.lstat(join(markerDirectory, 'workspace.json')),
        Deno.errors.NotFound,
      );
    });
  },
);

Deno.test('repair: cancellation after copying bytes never writes another chunk', async () => {
  await withFixture(async ({ primary, input, operation, snapshot }) => {
    await Deno.writeTextFile(
      join(primary, 'compose.yaml'),
      `# ${'x'.repeat(150000)}\nservices:\n  web:\n    image: nginx\n`,
    );

    const controller = new AbortController();
    const { open } = Deno;
    let writes = 0;
    Deno.open = async (path, options) => {
      const file = await open(path, options);

      if (String(path) === join(input.root, 'compose.yaml') && options?.createNew) {
        const write = file.write.bind(file);
        file.write = async (bytes) => {
          writes += 1;
          const count = await write(bytes);
          controller.abort();

          return count;
        };
      }

      return file;
    };

    try {
      assertEquals((await operation({ controller }).create.execute(input)).errors, [
        'operation_cancelled',
      ]);
    } finally {
      Deno.open = open;
    }

    assertEquals(writes, 1);
    await assertRejects(() => Deno.lstat(join(input.root, 'compose.yaml')), Deno.errors.NotFound);
    assertEquals(
      Object.values((await snapshot()).workspaces)[0].resources.map(({ id }) => id),
      [input.root, join(input.root, 'ace.yaml')],
    );
  });
});

Deno.test('repair: enabling worktree config preserves an explicit main core.worktree', async () => {
  await withFixture(
    async ({ primary, input, operation }) => {
      await git(primary, 'config', 'core.worktree', primary);
      assert((await operation().create.execute(input)).success);
      assertEquals(await git(primary, 'rev-parse', '--show-toplevel'), primary);
      assertEquals(await git(input.root, 'rev-parse', '--show-toplevel'), input.root);
      assertEquals(await git(primary, 'status', '--porcelain=v1'), '');
      assertEquals(await git(input.root, 'status', '--porcelain=v1'), '');
    },
    { git: true },
  );
});

Deno.test(
  'repair: failed expansion retains old provenance and newly created repositories',
  async () => {
    await withFixture(
      async ({ directory, primary, state, input, operation, snapshot }) => {
        const temporary = join(directory, 'definition-temp');
        const definition = join(primary, 'definition');
        await Deno.rename(primary, temporary);
        await Deno.mkdir(primary);
        await Deno.rename(temporary, definition);
        const extra = join(primary, 'extra');
        await Deno.mkdir(join(extra, 'envdir'), { recursive: true });
        await Deno.writeTextFile(join(extra, 'envdir', 'file'), 'fixture');
        await git(extra, 'init', '--initial-branch=main');
        await git(extra, 'add', '.');
        const tree = await git(extra, 'write-tree');

        const commit = await git(
          extra,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.test',
          'commit-tree',
          tree,
          '-m',
          'fixture',
        );

        await git(extra, 'update-ref', 'refs/heads/main', commit);
        const manifest = JSON.parse(await Deno.readTextFile(join(definition, 'ace.yaml')));
        manifest.repositories.app.path = 'definition';
        manifest.compose.projectDirectory = '..';
        manifest.compose.definitionRepository = 'app';
        manifest.repositories.extra = {
          path: 'extra',
          baseRef: 'main',
          environmentFiles: [{ source: 'envdir', destination: '.env' }],
        };

        manifest.services.other = { repositories: ['extra'] };
        await Deno.writeTextFile(join(definition, 'ace.yaml'), JSON.stringify(manifest));
        await git(definition, 'add', 'ace.yaml');
        const rootTree = await git(definition, 'write-tree');

        const rootCommit = await git(
          definition,
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.test',
          'commit-tree',
          rootTree,
          '-m',
          'extra repository',
        );

        await git(definition, 'update-ref', 'refs/heads/main', rootCommit);
        const loaded = await loadProject(join(definition, 'ace.yaml'));
        assert(loaded.success);

        const registered = await createRegister({ state, trace: trace() }).execute({
          manifestPath: loaded.data.manifestPath,
        });

        assert(registered.success);
        const registry = await snapshot();

        const expandedInput = {
          ...input,
          project: loaded.data,
          installation: registry.installations[registered.data.installationId],
        };

        const normalize = async () =>
          succeed(
            ComposeSchema.parse({
              services: { web: { image: 'nginx' }, other: { image: 'nginx' } },
            }),
          );

        const first = await operation({ normalize }).create.execute(expandedInput);
        assert(first.success);
        const second = operation({ normalize });

        const result = await second.create.execute({
          ...expandedInput,
          services: ['other'],
          expand: true,
        });

        assertEquals(result.errors, ['source_missing']);
        const saved = Object.values((await snapshot()).workspaces)[0];
        assertEquals(saved.resources.slice(0, first.data.resources.length), first.data.resources);
        assertEquals(saved.resources.at(-1), {
          kind: 'worktree',
          id: join(input.root, 'extra'),
          ownership: 'workspace',
          persistent: false,
          createdByOperation: second.runTrace.invocationId,
          state: 'present',
        });

        assertEquals(saved.repositories.app, first.data.repositories.app);
        assertEquals(saved.repositories.extra, {
          primaryPath: extra,
          workspacePath: join(input.root, 'extra'),
          branch: 'ace/feature',
          baseCommit: commit,
        });
      },
      { git: true },
    );
  },
);

Deno.test('repair: failed copy cleanup inventories the surviving partial file', async () => {
  await withFixture(
    async ({ input, operation, snapshot }) => {
      const target = join(input.root, '.env');
      const { open } = Deno;
      const { remove } = Deno;
      const { create, runTrace } = operation();
      Deno.open = async (path, options) => {
        const file = await open(path, options);

        if (String(path) === target && options?.createNew) {
          const write = file.write.bind(file);
          file.write = async (bytes) => {
            await write(bytes.subarray(0, 5));
            throw new Deno.errors.WriteZero('injected copy failure');
          };
        }

        return file;
      };

      Deno.remove = (path, options) => {
        if (String(path) === target) {
          return Promise.reject(new Deno.errors.PermissionDenied('injected cleanup failure'));
        }

        return remove(path, options);
      };

      try {
        assertEquals((await create.execute(input)).errors, ['permission_required']);
      } finally {
        Deno.open = open;
        Deno.remove = remove;
      }

      assertEquals(await Deno.readTextFile(target), 'VALUE');
      const saved = Object.values((await snapshot()).workspaces)[0];
      assertEquals(
        saved.resources.map(({ id, createdByOperation }) => ({ id, createdByOperation })),
        [
          { id: input.root, createdByOperation: runTrace.invocationId },
          { id: target, createdByOperation: runTrace.invocationId },
        ],
      );
    },
    { git: true },
  );
});
