import { assert, assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { succeed } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { createProcessRunner, type ProcessRunner } from '@/infrastructure/process.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { resolveContext } from '@/projects/resolve.ts';
import { ComposeSchema } from '@/stacks/plan.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import type { MaterializationFailure, SourceMaterializer } from '@/workspaces/contracts.ts';
import { createCreate, workspaceCreationLockKey } from '@/workspaces/operations/create.ts';

const testRoot = '/private/tmp/ace-tests';

async function temporaryRoot(): Promise<string> {
  await Deno.mkdir(testRoot, { recursive: true });

  return Deno.makeTempDir({ dir: testRoot });
}

async function holdLock(stateDirectory: string, key: string): Promise<string> {
  const path = join(stateDirectory, 'locks', key);
  const owner = `${JSON.stringify({ host: 'other', pid: 1, operationId: 'owner' })}\n`;

  await Deno.mkdir(path, { recursive: true });
  await Deno.writeTextFile(join(path, 'owner.json'), owner);

  return owner;
}

// Releases a held lock after a delay and returns the owner record observed just before release.
async function releaseAfter(stateDirectory: string, key: string, delay: number): Promise<string> {
  await new Promise((resolve) => {
    setTimeout(resolve, delay);
  });

  const path = join(stateDirectory, 'locks', key);
  const owner = await Deno.readTextFile(join(path, 'owner.json'));
  await Deno.remove(path, { recursive: true });

  return owner;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

Deno.test(
  'a queued update cancelled while the lock is held returns operation_cancelled and leaves the owner intact',
  async () => {
    const root = await temporaryRoot();
    const state = createState(root);

    try {
      const owner = await holdLock(root, 'registry');
      const controller = new AbortController();
      let mutated = false;

      const queued = state.update(
        'queued',
        () => {
          mutated = true;

          return succeed(null);
        },
        controller.signal,
      );

      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });

      const abortedAt = performance.now();
      controller.abort();

      const result = await queued;
      const wakeMs = performance.now() - abortedAt;

      assertEquals(result, { success: false, errors: ['operation_cancelled'] });
      assertEquals(mutated, false);
      assertEquals(wakeMs < 100, true, `woke ${wakeMs}ms after abort`);
      assertEquals(await exists(join(root, 'registry.json')), false);
      assertEquals(await Deno.readTextFile(join(root, 'locks', 'registry', 'owner.json')), owner);

      await Deno.remove(join(root, 'locks', 'registry'), { recursive: true });

      const reused = await state.update('reused', (registry) => succeed(registry.revision));

      assertEquals(reused, { success: true, data: 0, errors: [] });
      assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
      assertEquals(await exists(join(root, 'locks', 'registry')), false);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('a pre-aborted update on an uncontended lock still runs and persists', async () => {
  const root = await temporaryRoot();
  const state = createState(root);

  try {
    const controller = new AbortController();
    controller.abort();

    const result = await state.update(
      'uncontended',
      (registry) => succeed(registry.revision),
      controller.signal,
    );

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await exists(join(root, 'locks', 'registry')), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// The seam is the staged rename that publishes ownership: the caller has queued (it read the
// held owner), won the directory, and published its owner.json when the abort lands.
Deno.test('a queued caller aborted while recording ownership never runs its action', async () => {
  const root = await temporaryRoot();
  const state = createState(root);
  const lockPath = join(root, 'locks', 'registry');
  const { rename, readTextFile } = Deno;

  try {
    for (const successor of [false, true]) {
      const controller = new AbortController();
      let successorBytes: string | null = null;
      let ran = false;
      let observedQueued: () => void = () => {};

      const queuedSeen = new Promise<void>((resolve) => {
        observedQueued = resolve;
      });

      await holdLock(root, 'registry');

      Deno.readTextFile = (path, options) => {
        if (String(path) === join(lockPath, 'owner.json')) {
          observedQueued();
        }

        return readTextFile(path, options);
      };

      Deno.rename = async (oldPath, newPath) => {
        await rename(oldPath, newPath);

        if (String(newPath) === lockPath) {
          if (successor) {
            successorBytes = await writeOwner(root, 'registry', {
              operationId: 'successor',
              heartbeatAt: new Date().toISOString(),
            });
          }

          controller.abort();
        }
      };

      const queued = state.update(
        'queued',
        () => {
          ran = true;

          return succeed(null);
        },
        controller.signal,
      );

      await queuedSeen;
      await Deno.remove(lockPath, { recursive: true });

      assertEquals(await queued, { success: false, errors: ['operation_cancelled'] });

      Deno.readTextFile = readTextFile;
      Deno.rename = rename;

      assertEquals(ran, false);
      assertEquals(await exists(join(root, 'registry.json')), false);

      if (successorBytes === null) {
        assertEquals(await exists(lockPath), false);
      } else {
        assertEquals(await Deno.readTextFile(join(lockPath, 'owner.json')), successorBytes);
        assertEquals(await lockEntries(root), ['registry']);
        await Deno.remove(lockPath, { recursive: true });
      }
    }
  } finally {
    Deno.readTextFile = readTextFile;
    Deno.rename = rename;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'a pre-aborted contended journal leaves both owner and journal bytes intact',
  async () => {
    const root = await temporaryRoot();
    const state = createState(root);
    const id = crypto.randomUUID();
    const path = join(root, 'journals', `${id}.jsonl`);

    try {
      await state.journal(id, 'copy_file', '/target', 'intent');

      const before = await Deno.readFile(path);
      const owner = await holdLock(root, `journal-${id}`);
      const controller = new AbortController();
      controller.abort();

      const error = await assertRejects(
        () => state.journal(id, 'copy_file', '/target', 'completed', [], controller.signal),
        DOMException,
        'operation_cancelled',
      );

      assertEquals(error.name, 'AbortError');
      assertEquals(await Deno.readFile(path), before);
      assertEquals(
        await Deno.readTextFile(join(root, 'locks', `journal-${id}`, 'owner.json')),
        owner,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('CLI register cancelled while queued exits 130 without registering', async () => {
  const root = await temporaryRoot();
  const stateDirectory = join(root, 'state');
  const outputs: string[] = [];

  try {
    await Deno.writeTextFile(join(root, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    await Deno.writeTextFile(
      join(root, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: cancel-fixture }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    const owner = await holdLock(stateDirectory, 'registry');
    const controller = new AbortController();

    const exit = runCli({
      args: ['project', 'register', join(root, 'ace.yaml'), '--json'],
      cwd: root,
      environment: {},
      stateDirectory,
      stdout: (output) => {
        outputs.push(output);
      },
      stderr: () => {},
      signal: controller.signal,
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });

    controller.abort();

    assertEquals(await exit, 130);
    assertEquals(outputs.length, 1);
    assertEquals(JSON.parse(outputs[0]).result, {
      success: false,
      errors: ['operation_cancelled'],
    });

    assertEquals(await exists(join(stateDirectory, 'registry.json')), false);
    assertEquals(
      await Deno.readTextFile(join(stateDirectory, 'locks', 'registry', 'owner.json')),
      owner,
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('journal restores a missing final newline before appending', async () => {
  const root = await temporaryRoot();
  const state = createState(root);
  const id = crypto.randomUUID();
  const path = join(root, 'journals', `${id}.jsonl`);

  try {
    await state.journal(id, 'copy_file', '/target', 'intent');

    const first = await Deno.readTextFile(path);
    const truncated = first.slice(0, -1);
    await Deno.writeTextFile(path, truncated);

    await state.journal(id, 'copy_file', '/target', 'completed');
    await state.journal(id, 'finish', '/target', 'completed');

    const lines = (await Deno.readTextFile(path)).split('\n');

    assertEquals(lines.length, 4);
    assertEquals(lines[0], truncated);
    assertEquals(lines[3], '');
    assertEquals(
      lines.slice(0, 3).map((line) => {
        const { sequence, step, outcome } = JSON.parse(line);

        return [sequence, step, outcome];
      }),
      [
        [1, 'copy_file', 'intent'],
        [2, 'copy_file', 'completed'],
        [3, 'finish', 'completed'],
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('journal rejects invalid or incomplete tails without modifying bytes', async () => {
  const root = await temporaryRoot();
  const state = createState(root);

  try {
    for (const tail of ['{"sequence":2,"operationId":"', 'NOT_JSON\n', 'null', '{}', '\n', ' ']) {
      const id = crypto.randomUUID();
      const path = join(root, 'journals', `${id}.jsonl`);

      await state.journal(id, 'copy_file', '/target', 'intent');
      await Deno.writeTextFile(path, tail, { append: true });

      const before = await Deno.readFile(path);

      await assertRejects(
        () => state.journal(id, 'copy_file', '/target', 'completed'),
        Error,
        'state_invalid',
      );

      assertEquals(await Deno.readFile(path), before);
    }

    const id = crypto.randomUUID();
    const path = join(root, 'journals', `${id}.jsonl`);
    await Deno.writeTextFile(path, '\n');

    await assertRejects(
      () => state.journal(id, 'copy_file', '/target', 'intent'),
      Error,
      'state_invalid',
    );

    assertEquals(await Deno.readFile(path), new Uint8Array([10]));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('journal appends one newline-terminated record per call', async () => {
  const root = await temporaryRoot();
  const state = createState(root);
  const id = crypto.randomUUID();

  try {
    await state.journal(id, 'copy_file', '/target', 'intent');
    await state.journal(id, 'copy_file', '/target', 'failed', ['copy_failed']);

    const lines = (await Deno.readTextFile(join(root, 'journals', `${id}.jsonl`))).split('\n');

    assertEquals(lines.length, 3);
    assertEquals(lines[2], '');
    assertEquals(
      lines.slice(0, 2).map((line) => {
        const { sequence, operationId, step, target, outcome, errors } = JSON.parse(line);

        return { sequence, operationId, step, target, outcome, errors };
      }),
      [
        {
          sequence: 1,
          operationId: id,
          step: 'copy_file',
          target: '/target',
          outcome: 'intent',
          errors: [],
        },
        {
          sequence: 2,
          operationId: id,
          step: 'copy_file',
          target: '/target',
          outcome: 'failed',
          errors: ['copy_failed'],
        },
      ],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function projectFixture(root: string, setup = false, overrides = {}) {
  const primary = join(root, 'primary');
  const state = createState(join(root, 'state'));

  const trace: Trace = {
    invocationId: crypto.randomUUID(),
    projectId: null,
    workspaceId: null,
    report: {},
    emit: () => {},
  };

  await Deno.mkdir(primary);
  await Deno.writeTextFile(join(primary, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(join(primary, 'env.example'), 'VALUE=example\n');
  await Deno.writeTextFile(
    join(primary, 'ace.yaml'),
    JSON.stringify({
      schemaVersion: 1,
      project: { id: 'lock-fixture' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['web'] },
      repositories: setup
        ? {
            app: {
              path: '.',
              environmentFiles: [{ source: 'env.example', destination: '.env' }],
            },
          }
        : {},
      ...overrides,
    }),
  );

  const registered = await createRegister({ state, trace }).execute({
    manifestPath: join(primary, 'ace.yaml'),
  });

  assert(registered.success);

  const context = await resolveContext({ state, cwd: primary, environment: {} });
  assert(context.success);

  return { primary, state, trace, context: context.data };
}

Deno.test(
  'CLI workspace creation cancels at workspace and registry locks without effects',
  async () => {
    for (const lock of ['workspace', 'registry']) {
      const root = await temporaryRoot();

      try {
        const { primary, state, context } = await projectFixture(root);
        const workspaceLock = await workspaceCreationLockKey(context.installation.id, 'queued');
        const key = lock === 'workspace' ? workspaceLock : 'registry';
        const owner = await holdLock(state.directory, key);
        const before = await Deno.readFile(join(state.directory, 'registry.json'));
        const controller = new AbortController();
        const outputs: string[] = [];
        const requests: string[][] = [];

        const runner: ProcessRunner = {
          async run({ argv }) {
            requests.push(argv);

            const replies: Record<string, string> = {
              context: '[{"Endpoints":{"docker":{"Host":"unix:///fixture"}}}]',
              info: 'fixture',
              ps: '',
              compose: '{"services":{"web":{"image":"nginx"}}}',
            };

            assert(argv[0] in replies, JSON.stringify(argv));

            return succeed({
              exitCode: 0,
              signal: null,
              timedOut: false,
              cancelled: false,
              stdout: replies[argv[0]],
              stderr: '',
              truncated: false,
            });
          },
        };

        const pending = runCli({
          args: ['workspace', 'create', 'queued', '--root', join(root, 'queued'), '--json'],
          cwd: primary,
          environment: {},
          stateDirectory: state.directory,
          signal: controller.signal,
          runner,
          stdout: (output) => {
            outputs.push(output);
          },
          stderr: () => {},
        });

        await new Promise((resolve) => {
          setTimeout(resolve, 400);
        });

        controller.abort();

        assertEquals(await pending, 130);
        assertEquals(outputs.length, 1);
        assertEquals(JSON.parse(outputs[0]).result, {
          success: false,
          errors: ['operation_cancelled'],
        });

        assertEquals(await Deno.readFile(join(state.directory, 'registry.json')), before);
        assertEquals(await exists(join(root, 'queued')), false);
        assertEquals(
          await Deno.readTextFile(join(state.directory, 'locks', key, 'owner.json')),
          owner,
        );

        if (lock === 'workspace') {
          assertEquals(requests, [
            ['context', 'inspect'],
            ['info', '--format', '{{.ID}}'],
            ['ps', '--all', '--quiet', '--no-trunc'],
          ]);
        } else {
          assertEquals(await exists(join(state.directory, 'locks', workspaceLock)), false);
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }
  },
);

Deno.test(
  'setup cancellation at a journal lock returns operation_cancelled without copying',
  async () => {
    const root = await temporaryRoot();

    try {
      const { primary, state, trace, context } = await projectFixture(root, true);
      const key = `journal-${trace.invocationId}`;
      const owner = await holdLock(state.directory, key);
      const controller = new AbortController();

      const pending = createSetup({
        state,
        trace,
        signal: controller.signal,
        runner: createProcessRunner(),
      }).execute({ project: context.project, offline: true });

      await new Promise((resolve) => {
        setTimeout(resolve, 400);
      });

      controller.abort();

      assertEquals(await pending, { success: false, errors: ['operation_cancelled'] });
      assertEquals(trace.report.setup, { cloned: [], environmentFiles: [] });
      assertEquals(await exists(join(primary, '.env')), false);
      assertEquals(
        await exists(join(state.directory, 'journals', `${trace.invocationId}.jsonl`)),
        false,
      );

      assertEquals(
        await Deno.readTextFile(join(state.directory, 'locks', key, 'owner.json')),
        owner,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'setup retains a completed copy when its completion journal wait is cancelled',
  async () => {
    const root = await temporaryRoot();
    let wake: ReturnType<typeof setTimeout> | undefined;

    try {
      const { primary, state, trace, context } = await projectFixture(root, true);
      const controller = new AbortController();
      const key = `journal-${trace.invocationId}`;
      let owner = '';

      const result = await createSetup({
        state: {
          ...state,
          journal: async (...args: Parameters<typeof state.journal>) => {
            if (args[3] === 'completed') {
              owner = await holdLock(state.directory, key);
              wake = setTimeout(() => controller.abort(), 50);
            }

            return state.journal(...args);
          },
        },
        trace,
        signal: controller.signal,
        runner: createProcessRunner(),
      }).execute({ project: context.project, offline: true });

      assertEquals(result, { success: false, errors: ['operation_cancelled'] });
      assertEquals(trace.report.setup, { cloned: [], environmentFiles: [join(primary, '.env')] });
      assertEquals(await Deno.readTextFile(join(primary, '.env')), 'VALUE=example\n');
      assertEquals(
        await Deno.readTextFile(join(state.directory, 'locks', key, 'owner.json')),
        owner,
      );
    } finally {
      clearTimeout(wake);
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'workspace journal cancellation persists failed state and retained source inventory',
  async () => {
    for (const stepToBlock of ['source_materialize', 'copy_file']) {
      const root = await temporaryRoot();

      try {
        const { state, trace, context } = await projectFixture(root);
        const key = `journal-${trace.invocationId}`;
        const controller = new AbortController();
        let owner = '';
        let wake: ReturnType<typeof setTimeout> | undefined;

        const gatedState = {
          ...state,
          journal: async (...args: Parameters<typeof state.journal>) => {
            if (!owner && args[1] === stepToBlock) {
              owner = await holdLock(state.directory, key);
              wake = setTimeout(() => controller.abort(), 50);
            }

            return state.journal(...args);
          },
        };

        try {
          const result = await createCreate({
            state: gatedState,
            trace,
            signal: controller.signal,
            source: createSourceMaterializer({
              state: gatedState,
              trace,
              runner: createProcessRunner(),
              signal: controller.signal,
            }),
            inspectHost: async () => succeed({ daemonId: 'fixture', local: true, bindings: [] }),
            normalize: async () =>
              succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } })),
            available: async () => true,
          }).execute({ ...context, name: 'queued', root: join(root, 'queued') });

          assertEquals(result, { success: false, errors: ['operation_cancelled'] });

          const registry = await state.read();
          assert(registry.success);

          const workspaces = Object.values(registry.data.workspaces);
          assertEquals(workspaces.length, 1);
          assertEquals(workspaces[0].state, 'failed');
          assertEquals(workspaces[0].activeOperationId, null);
          assertEquals(workspaces[0].lastOperationId, trace.invocationId);
          assertEquals(
            workspaces[0].resources.map(({ id }) => id),
            stepToBlock === 'copy_file' ? [join(root, 'queued')] : [],
          );

          assertEquals(await exists(join(root, 'queued', 'ace.yaml')), false);
          assertEquals(
            await Deno.readTextFile(join(state.directory, 'locks', key, 'owner.json')),
            owner,
          );
        } finally {
          clearTimeout(wake);
        }
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }
  },
);

const ports = {
  ports: { web: { service: 'web', target: 80, variable: 'ACE_PORT_WEB', preferred: 18080 } },
};

function fixtureCreate(
  { state, trace }: { state: ReturnType<typeof createState>; trace: Trace },
  signal: AbortSignal,
  source: SourceMaterializer,
) {
  return createCreate({
    state,
    trace,
    signal,
    source,
    inspectHost: async () => succeed({ daemonId: 'fixture', local: true, bindings: [] }),
    normalize: async () => succeed(ComposeSchema.parse({ services: { web: { image: 'nginx' } } })),
    available: async () => true,
  });
}

Deno.test(
  'workspace creation cancelled at the registry after source effects persists failed retained inventory',
  async () => {
    for (const variant of ['registry-failure', 'registry-success']) {
      const root = await temporaryRoot();

      try {
        const { state, trace, context } = await projectFixture(root, false, ports);
        const controller = new AbortController();
        const target = join(root, 'queued');
        let released: Promise<string> | undefined;
        let reservations: unknown;
        let materialized: unknown;

        const block = async () => {
          const registry = await state.read();
          assert(registry.success);
          reservations = registry.data.reservations;
          await holdLock(state.directory, 'registry');
          released = releaseAfter(state.directory, 'registry', 300);
          controller.abort();
        };

        const gatedState = {
          ...state,
          journal: async (...args: Parameters<typeof state.journal>) => {
            await state.journal(...args);

            if (
              variant === 'registry-failure' &&
              !released &&
              args[1] === 'copy_file' &&
              args[3] === 'completed'
            ) {
              await block();
            }
          },
        };

        const actual = createSourceMaterializer({
          state: gatedState,
          trace,
          runner: createProcessRunner(),
          signal: controller.signal,
        });

        const result = await fixtureCreate({ state: gatedState, trace }, controller.signal, {
          materialize: async (input) => {
            const outcome = await actual.materialize(input);
            materialized = outcome;

            if (variant === 'registry-success' && outcome.success) {
              await block();
            }

            return outcome;
          },
        }).execute({ ...context, name: 'queued', root: target });

        const expected =
          variant === 'registry-failure'
            ? [target, join(target, 'ace.yaml')]
            : [
                target,
                join(target, 'ace.yaml'),
                join(target, 'compose.yaml'),
                join(target, '.ace'),
                join(target, '.ace', 'workspace.json'),
              ];

        assertEquals(result, { success: false, errors: ['operation_cancelled'] }, variant);
        assertEquals(
          await released,
          `${JSON.stringify({ host: 'other', pid: 1, operationId: 'owner' })}\n`,
        );

        if (variant === 'registry-failure') {
          assert(materialized && typeof materialized === 'object' && 'retained' in materialized);
          assertEquals(
            (materialized as MaterializationFailure).retained?.resources.map(({ id }) => id),
            expected,
          );
        }

        const registry = await state.read();
        assert(registry.success);

        const [workspace] = Object.values(registry.data.workspaces);
        assertEquals(Object.keys(registry.data.workspaces).length, 1);
        assertEquals(workspace.state, 'failed', variant);
        assertEquals(workspace.activeOperationId, null);
        assertEquals(workspace.lastOperationId, trace.invocationId);
        assertEquals(workspace.repositories, {});
        assertEquals(
          workspace.resources.map(({ id, createdByOperation }) => [id, createdByOperation]),
          expected.map((id) => [id, trace.invocationId]),
          variant,
        );

        assertEquals(registry.data.reservations, reservations);
        assertEquals(registry.data.reservations.length, 1);
        assertEquals(registry.data.reservations[0].workspaceId, workspace.id);
        assertEquals(await exists(join(target, 'compose.yaml')), variant === 'registry-success');
        assertEquals(await exists(join(state.directory, 'locks', 'registry')), false);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    }
  },
);

Deno.test(
  'workspace expansion cancelled at the registry persists failed state with the expanded inventory',
  async () => {
    const root = await temporaryRoot();

    try {
      const { primary, state, trace, context } = await projectFixture(root, false, {
        ...ports,
        repositories: { app: { path: 'app' } },
      });

      const controller = new AbortController();
      const target = join(root, 'queued');
      const requested: string[][] = [];
      let released: Promise<string> | undefined;
      let reservations: unknown;

      const resource = (id: string, kind: 'file' | 'worktree') => ({
        kind,
        id,
        ownership: 'workspace' as const,
        persistent: false,
        createdByOperation: trace.invocationId,
        state: 'present' as const,
      });

      const record = {
        primaryPath: join(primary, 'app'),
        workspacePath: join(target, 'app'),
        branch: 'ace/queued',
        baseCommit: 'fixture',
      };

      const expandedProject = {
        ...context.project,
        manifest: {
          ...context.project.manifest,
          services: {
            web: {
              repositories: ['app'],
              kind: 'daemon' as const,
              gitAccess: false,
            },
          },
        },
      };

      const result = await fixtureCreate({ state, trace }, controller.signal, {
        materialize: async ({ repositories }) => {
          requested.push(repositories);

          if (requested.length === 1) {
            return succeed({
              project: expandedProject,
              repositories: {},
              resources: [resource(target, 'file')],
            });
          }

          const registry = await state.read();
          assert(registry.success);
          reservations = registry.data.reservations;
          await holdLock(state.directory, 'registry');
          released = releaseAfter(state.directory, 'registry', 300);
          controller.abort();

          return succeed({
            project: expandedProject,
            repositories: { app: record },
            resources: [resource(record.workspacePath, 'worktree')],
          });
        },
      }).execute({ ...context, name: 'queued', root: target });

      assertEquals(result, { success: false, errors: ['operation_cancelled'] });
      assertEquals(requested, [[], ['app']]);
      assertEquals(
        await released,
        `${JSON.stringify({ host: 'other', pid: 1, operationId: 'owner' })}\n`,
      );

      const registry = await state.read();
      assert(registry.success);

      const [workspace] = Object.values(registry.data.workspaces);
      assertEquals(workspace.state, 'failed');
      assertEquals(workspace.activeOperationId, null);
      assertEquals(workspace.lastOperationId, trace.invocationId);
      assertEquals(workspace.repositories, { app: record });
      assertEquals(workspace.resources, [
        resource(target, 'file'),
        resource(record.workspacePath, 'worktree'),
      ]);

      assertEquals(registry.data.reservations, reservations);
      assertEquals(registry.data.reservations.length, 1);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'retention journal cancellation still returns and persists the materializer inventory',
  async () => {
    const root = await temporaryRoot();

    try {
      const { state, trace, context } = await projectFixture(root);
      const controller = new AbortController();
      const target = join(root, 'queued');
      const key = `journal-${trace.invocationId}`;
      const journalPath = join(state.directory, 'journals', `${trace.invocationId}.jsonl`);
      let owner = '';
      let journalBytes: Uint8Array | undefined;
      let materialized: unknown;

      const gatedState = {
        ...state,
        journal: async (...args: Parameters<typeof state.journal>) => {
          await state.journal(...args);

          if (!owner && args[1] === 'copy_file' && args[3] === 'completed') {
            owner = await holdLock(state.directory, key);
            journalBytes = await Deno.readFile(journalPath);
            controller.abort();
          }
        },
      };

      const actual = createSourceMaterializer({
        state: gatedState,
        trace,
        runner: createProcessRunner(),
        signal: controller.signal,
      });

      const result = await fixtureCreate({ state: gatedState, trace }, controller.signal, {
        materialize: async (input) => {
          materialized = await actual.materialize(input).catch((error) => ({ rejected: error }));

          return materialized as Awaited<ReturnType<SourceMaterializer['materialize']>>;
        },
      }).execute({ ...context, name: 'queued', root: target });

      const retained = [target, join(target, 'ace.yaml')];

      assertEquals(result, { success: false, errors: ['operation_cancelled'] });
      assertEquals(materialized, {
        success: false,
        errors: ['operation_cancelled'],
        retained: {
          repositories: {},
          resources: retained.map((id) => ({
            kind: 'file',
            id,
            ownership: 'workspace',
            persistent: false,
            createdByOperation: trace.invocationId,
            state: 'present',
          })),
        },
      });

      const registry = await state.read();
      assert(registry.success);

      const [workspace] = Object.values(registry.data.workspaces);
      assertEquals(workspace.state, 'failed');
      assertEquals(workspace.activeOperationId, null);
      assertEquals(workspace.lastOperationId, trace.invocationId);
      assertEquals(
        workspace.resources.map(({ id }) => id),
        retained,
      );

      assertEquals(await exists(join(target, 'compose.yaml')), false);
      assertEquals(await exists(join(target, '.ace')), false);
      assertEquals(await Deno.readFile(journalPath), journalBytes);
      assertEquals(
        await Deno.readTextFile(join(state.directory, 'locks', key, 'owner.json')),
        owner,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

const pastInstant = '2026-01-01T00:00:00.000Z';

type ProbeVerdict = 'alive' | 'absent' | 'unknown';

function fastState(root: string, verdict: ProbeVerdict, probed: number[] = [], staleAfterMs = 200) {
  return createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs },
    processProbe: (pid) => {
      probed.push(pid);

      return Promise.resolve(verdict);
    },
  });
}

async function writeOwner(
  stateDirectory: string,
  key: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  const owner = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 424242,
    processStart: null,
    operationId: 'crashed',
    token: crypto.randomUUID(),
    acquiredAt: pastInstant,
    heartbeatAt: pastInstant,
    ...overrides,
  })}\n`;

  await Deno.mkdir(path, { recursive: true });
  await Deno.writeTextFile(join(path, 'owner.json'), owner);

  return owner;
}

async function lockEntries(stateDirectory: string): Promise<string[]> {
  const names: string[] = [];

  for await (const entry of Deno.readDir(join(stateDirectory, 'locks'))) {
    names.push(entry.name);
  }

  return names.sort();
}

Deno.test('a same-host owner that died with a lapsed heartbeat is reclaimed', async () => {
  const root = await temporaryRoot();
  const probed: number[] = [];
  const state = fastState(root, 'absent', probed);

  try {
    await writeOwner(root, 'registry');

    const result = await state.update('reclaimer', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(probed.includes(424242), true);
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await lockEntries(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a lock is never reclaimed without proof its local owner is gone', async () => {
  const root = await temporaryRoot();

  try {
    const freshInstant = new Date().toISOString();

    const cases: Array<[string, ProbeVerdict, Record<string, unknown> | 'missing' | 'garbage']> = [
      ['alive-owner', 'alive', {}],
      ['unprovable-owner', 'unknown', {}],
      ['fresh-heartbeat', 'absent', { heartbeatAt: new Date().toISOString() }],
      [
        'foreign-host',
        'absent',
        { host: 'another-host.invalid', acquiredAt: freshInstant, heartbeatAt: freshInstant },
      ],
      ['missing-token', 'absent', { token: undefined }],
      ['bad-pid', 'absent', { pid: -1 }],
      ['bad-heartbeat', 'absent', { heartbeatAt: 'yesterday' }],
      ['legacy-owner', 'absent', 'garbage'],
      ['missing-owner', 'absent', 'missing'],
    ];

    for (const [name, verdict, owner] of cases) {
      const directory = join(root, name);
      // Under an absent probe only freshness (lease or directory age) protects the lock, so the
      // grace must outlast the whole wait; alive/unknown owners keep the lapsed 200ms lease.
      const state = fastState(directory, verdict, [], verdict === 'absent' ? 5_000 : 200);
      let bytes: string | null = null;

      if (owner === 'missing') {
        await Deno.mkdir(join(directory, 'locks', 'registry'), { recursive: true });
      } else if (owner === 'garbage') {
        bytes = await holdLock(directory, 'registry');
      } else {
        bytes = await writeOwner(directory, 'registry', owner);
      }

      let ran = false;

      const result = await state.update(name, () => {
        ran = true;

        return succeed(null);
      });

      assertEquals(result, { success: false, errors: ['operation_busy'] }, name);
      assertEquals(ran, false, name);
      assertEquals(await exists(join(directory, 'registry.json')), false, name);
      assertEquals(await lockEntries(directory), ['registry'], name);

      if (bytes === null) {
        assertEquals(await exists(join(directory, 'locks', 'registry', 'owner.json')), false);
      } else {
        assertEquals(
          await Deno.readTextFile(join(directory, 'locks', 'registry', 'owner.json')),
          bytes,
          name,
        );
      }
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a held lock records validated owner metadata and refreshes its heartbeat', async () => {
  const root = await temporaryRoot();
  const state = fastState(root, 'alive');
  const path = join(root, 'locks', 'registry', 'owner.json');

  try {
    const result = await state.update('holder', async () => {
      const first = JSON.parse(await Deno.readTextFile(path));

      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });

      const second = JSON.parse(await Deno.readTextFile(path));

      return succeed({ first, second });
    });

    assert(result.success);

    const { first, second } = result.data;

    assertEquals(Object.keys(first).sort(), [
      'acquiredAt',
      'heartbeatAt',
      'host',
      'operationId',
      'pid',
      'processStart',
      'token',
    ]);

    assertEquals(first.host, Deno.hostname());
    assertEquals(first.pid, Deno.pid);
    assertEquals(first.operationId, 'holder');
    assertEquals(first.heartbeatAt, first.acquiredAt);
    assertEquals(/^[0-9a-f-]{36}$/.test(first.token), true, first.token);
    assertEquals(second.token, first.token);
    assertEquals(second.acquiredAt, first.acquiredAt);
    assertEquals(Date.parse(second.heartbeatAt) > Date.parse(first.heartbeatAt), true);
    assertEquals(await lockEntries(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('release leaves a lock alone once its acquisition token has changed', async () => {
  const root = await temporaryRoot();
  const state = fastState(root, 'alive');
  const path = join(root, 'locks', 'registry', 'owner.json');
  let replacement = '';

  try {
    const result = await state.update('superseded', async () => {
      replacement = await writeOwner(root, 'registry', {
        operationId: 'successor',
        heartbeatAt: new Date().toISOString(),
      });

      await new Promise((resolve) => {
        setTimeout(resolve, 120);
      });

      return succeed(null);
    });

    assertEquals(result, { success: true, data: null, errors: [] });
    assertEquals(await Deno.readTextFile(path), replacement);
    assertEquals(await lockEntries(root), ['registry']);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('lock timings are configurable and validated', async () => {
  const root = await temporaryRoot();

  try {
    for (const lockConfig of [
      { lockWaitMs: 0 },
      { lockBackoffMs: -1 },
      { heartbeatMs: Number.NaN },
      { heartbeatMs: 500, staleAfterMs: 500 },
    ]) {
      let thrown: unknown;

      try {
        createState(root, { lockConfig });
      } catch (error) {
        thrown = error;
      }

      assert(thrown instanceof Error, JSON.stringify(lockConfig));
      assertEquals(thrown.message, 'lock_config_invalid');
    }

    await holdLock(root, 'registry');

    const started = performance.now();

    const result = await createState(root, {
      lockConfig: { lockWaitMs: 150, lockBackoffMs: 10 },
    }).update('bounded', () => succeed(null));

    const waited = performance.now() - started;

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(waited >= 150 && waited < 1000, true, `waited ${waited}ms`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('nested locks follow workspace, registry, journal order within one flow', async () => {
  const root = await temporaryRoot();
  const state = fastState(root, 'alive');
  const id = crypto.randomUUID();

  try {
    const allowed = await state.lock('workspace-key', id, () =>
      state.update(id, async (registry) => {
        await state.journal(id, 'nested', '/target', 'intent');

        return succeed(registry.revision);
      }),
    );

    assertEquals(allowed, { success: true, data: 0, errors: [] });

    const parallel = await Promise.all([
      state.update('first', (registry) => succeed(registry.revision)),
      state.update('second', (registry) => succeed(registry.revision)),
    ]);

    assertEquals(
      parallel.map((result) => result.success),
      [true, true],
    );

    const inverted: Array<[string, () => Promise<unknown>]> = [
      [
        'registry inside journal',
        () => state.lock(`journal-${id}`, id, () => state.update(id, () => succeed(null))),
      ],
      [
        'workspace inside registry',
        () =>
          state.update(id, () =>
            state.lock('workspace-key', id, () => Promise.resolve(succeed(null))),
          ),
      ],
      ['registry re-entry', () => state.update(id, () => state.update(id, () => succeed(null)))],
      [
        'journal inside journal',
        () =>
          state.lock(`journal-${id}`, id, async () => {
            await state.journal(id, 'nested', '/target', 'intent');

            return succeed(null);
          }),
      ],
    ];

    for (const [name, attempt] of inverted) {
      const started = performance.now();

      await assertRejects(attempt, Error, 'lock_order_violation', name);
      assertEquals(performance.now() - started < 250, true, name);
      assertEquals(await lockEntries(root), [], name);
    }

    assertEquals((await state.replay(id)).success, true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('journal, replay, and recovery validate operation ids and step fields', async () => {
  const root = await temporaryRoot();
  const state = createState(root);
  const id = crypto.randomUUID();

  try {
    for (const operationId of ['', '../escape', 'a/b', 'x'.repeat(129)]) {
      await assertRejects(
        () => state.journal(operationId, 'step', '/t', 'intent'),
        Error,
        'state_invalid',
      );

      assertEquals(await state.replay(operationId), { success: false, errors: ['state_invalid'] });
      assertEquals(await state.recoverJournal(operationId), {
        success: false,
        errors: ['state_invalid'],
      });
    }

    for (const [step, target, outcome, errors] of [
      ['', '/t', 'intent', []],
      ['has space', '/t', 'intent', []],
      ['step', '', 'intent', []],
      ['step', '/t', 'bad outcome', []],
      ['step', '/t', 'failed', ['Not An Identifier']],
    ] as Array<[string, string, string, string[]]>) {
      await assertRejects(
        () => state.journal(id, step, target, outcome, errors),
        Error,
        'state_invalid',
      );
    }

    assertEquals(await exists(join(root, 'journals', `${id}.jsonl`)), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('replay returns typed records and rejects corrupt journals', async () => {
  const root = await temporaryRoot();
  const state = createState(root);
  const id = crypto.randomUUID();
  const path = join(root, 'journals', `${id}.jsonl`);

  try {
    assertEquals(await state.replay(id), { success: true, data: [], errors: [] });

    await state.journal(id, 'copy_file', '/target', 'intent');
    await state.journal(id, 'copy_file', '/target', 'failed', ['copy_failed']);

    const replayed = await state.replay(id);
    assert(replayed.success);
    assertEquals(
      replayed.data.map(({ timestamp, ...record }) => {
        assertEquals(new Date(timestamp).toISOString(), timestamp);

        return record;
      }),
      [
        {
          sequence: 1,
          operationId: id,
          step: 'copy_file',
          target: '/target',
          outcome: 'intent',
          errors: [],
        },
        {
          sequence: 2,
          operationId: id,
          step: 'copy_file',
          target: '/target',
          outcome: 'failed',
          errors: ['copy_failed'],
        },
      ],
    );

    const intact = await Deno.readTextFile(path);

    await Deno.writeTextFile(path, intact.slice(0, -1));
    const unterminated = await state.replay(id);
    assert(unterminated.success);
    assertEquals(unterminated.data, replayed.data);

    const second = JSON.parse(intact.split('\n')[1]);

    for (const corrupt of [
      `${intact}{"sequence":3,`,
      `${intact}\n`,
      intact.replace('"sequence":2', '"sequence":5'),
      intact.replace(
        `"operationId":"${id}","step":"copy_file","target":"/target","outcome":"failed"`,
        `"operationId":"other","step":"copy_file","target":"/target","outcome":"failed"`,
      ),
      `${intact.split('\n')[0]}\n${JSON.stringify({ ...second, errors: 'copy_failed' })}\n`,
      `${intact.split('\n')[0]}\n${JSON.stringify({ ...second, timestamp: 'later' })}\n`,
    ]) {
      await Deno.writeTextFile(path, corrupt);

      assertEquals(await state.replay(id), { success: false, errors: ['state_invalid'] });
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('recoverJournal atomically truncates to the longest valid prefix', async () => {
  const root = await temporaryRoot();
  // The held journal lock at the end is ownerless; a grace shorter than the wait would reclaim it.
  const state = fastState(root, 'alive', [], 5_000);
  const { rename } = Deno;
  const renamed: string[] = [];

  try {
    const id = crypto.randomUUID();
    const path = join(root, 'journals', `${id}.jsonl`);

    assertEquals(await state.recoverJournal(id), {
      success: true,
      data: { retained: 0, rewritten: false },
      errors: [],
    });

    await state.journal(id, 'a', '/t', 'intent');
    await state.journal(id, 'b', '/t', 'intent');
    await state.journal(id, 'c', '/t', 'intent');

    const lines = (await Deno.readTextFile(path)).split('\n');
    const intact = `${lines.slice(0, 3).join('\n')}\n`;

    assertEquals(await state.recoverJournal(id), {
      success: true,
      data: { retained: 3, rewritten: false },
      errors: [],
    });

    assertEquals(await Deno.readTextFile(path), intact);

    Deno.rename = async (oldPath, newPath) => {
      renamed.push(String(newPath));
      await rename(oldPath, newPath);
    };

    const cases: Array<[string, number, string]> = [
      [`${intact}{"sequence":4,"operat`, 3, intact],
      [`${lines[0]}\n${lines[1]}\nNOT_JSON\n${lines[2]}\n`, 2, `${lines[0]}\n${lines[1]}\n`],
      [`${lines[0]}\n${lines[2]}\n`, 1, `${lines[0]}\n`],
      [`${lines[0]}\n\n`, 1, `${lines[0]}\n`],
      [`garbage\n${intact}`, 0, ''],
      [`${lines[0]}\n${lines[1]}`, 2, `${lines[0]}\n${lines[1]}\n`],
    ];

    for (const [content, retained, expected] of cases) {
      await Deno.writeTextFile(path, content);
      renamed.length = 0;

      assertEquals(await state.recoverJournal(id), {
        success: true,
        data: { retained, rewritten: true },
        errors: [],
      });

      assertEquals(await Deno.readTextFile(path), expected);
      assertEquals(renamed.includes(path), true, 'recovery must replace the journal by rename');
      assertEquals((await Deno.stat(path)).mode! % 0o1000, 0o600);
      assertEquals(
        [...Deno.readDirSync(join(root, 'journals'))].map((entry) => entry.name),
        [`${id}.jsonl`],
      );

      assertEquals(await lockEntries(root), []);
    }

    Deno.rename = rename;

    await state.journal(id, 'after', '/t', 'intent');
    assertEquals(
      (await Deno.readTextFile(path))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).sequence),
      [1, 2, 3],
    );

    await Deno.writeTextFile(path, `${intact}torn`);

    const owner = await holdLock(root, `journal-${id}`);

    assertEquals(await state.recoverJournal(id), { success: false, errors: ['operation_busy'] });
    assertEquals(await Deno.readTextFile(path), `${intact}torn`);
    assertEquals(
      await Deno.readTextFile(join(root, 'locks', `journal-${id}`, 'owner.json')),
      owner,
    );
  } finally {
    Deno.rename = rename;
    await Deno.remove(root, { recursive: true });
  }
});

// ── Focused regressions for the ownerless/malformed/legacy lock repair ──────────

// Helper: create a young (recently modified) ownerless lock directory.
async function holdOwnerlessLock(stateDirectory: string, key: string, ageMs = 0): Promise<void> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });
  // Write a dummy file to control mtime.
  await Deno.writeTextFile(join(path, 'owner.json'), '{}');

  // Backdate the directory mtime if requested.
  const now = Date.now();
  const targetTime = new Date(now - ageMs);

  // Use utime to set the mtime.
  await Deno.utime(path, targetTime, targetTime);
}

// Helper: create a malformed/legacy owner.json (missing required fields).
async function holdMalformedLock(stateDirectory: string, key: string, ageMs = 0): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });
  // Write a malformed owner (missing token, pid, etc.).
  const text = `${JSON.stringify({ host: 'host', pid: 1 })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  if (ageMs > 0) {
    const targetTime = new Date(Date.now() - ageMs);

    await Deno.utime(path, targetTime, targetTime);
  }

  return text;
}

// Helper: create a legacy owner (missing required fields like token).
async function holdLegacyLock(
  stateDirectory: string,
  key: string,
  ageMs = 0,
  freshHeartbeat = false,
): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  // Write a legacy owner (no token field).
  const text = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 424242,
    operationId: 'legacy',
    acquiredAt: pastInstant,
    heartbeatAt: freshHeartbeat ? new Date().toISOString() : pastInstant,
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  if (ageMs > 0) {
    const targetTime = new Date(Date.now() - ageMs);

    await Deno.utime(path, targetTime, targetTime);
  }

  return text;
}

// Helper: create a legacy owner WITH a token (valid schema) but missing other fields.
async function holdLegacyLockWithToken(
  stateDirectory: string,
  key: string,
  ageMs = 0,
): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  // Write a legacy owner (has token but missing processStart).
  const text = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 424242,
    operationId: 'legacy',
    token: crypto.randomUUID(),
    acquiredAt: pastInstant,
    heartbeatAt: pastInstant,
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  if (ageMs > 0) {
    const targetTime = new Date(Date.now() - ageMs);

    await Deno.utime(path, targetTime, targetTime);
  }

  return text;
}

// Helper: create a valid foreign-host owner with expired heartbeat.
async function holdForeignOwner(stateDirectory: string, key: string, ageMs = 0): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  const text = `${JSON.stringify({
    host: 'foreign-host.invalid',
    pid: 424242,
    processStart: null,
    operationId: 'foreign',
    token: crypto.randomUUID(),
    acquiredAt: pastInstant,
    heartbeatAt: pastInstant,
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  if (ageMs > 0) {
    const targetTime = new Date(Date.now() - ageMs);

    await Deno.utime(path, targetTime, targetTime);
  }

  return text;
}

// Helper: create a fresh foreign-host owner (heartbeat within lease).
async function holdFreshForeignOwner(stateDirectory: string, key: string): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  const text = `${JSON.stringify({
    host: 'foreign-host.invalid',
    pid: 424242,
    processStart: null,
    operationId: 'foreign',
    token: crypto.randomUUID(),
    acquiredAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  return text;
}

// Helper: create a valid same-host owner with absent probe.
async function holdSameHostAbsent(stateDirectory: string, key: string, ageMs = 0): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  const text = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 424242,
    processStart: null,
    operationId: 'same-host',
    token: crypto.randomUUID(),
    acquiredAt: pastInstant,
    heartbeatAt: pastInstant,
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  if (ageMs > 0) {
    const targetTime = new Date(Date.now() - ageMs);

    await Deno.utime(path, targetTime, targetTime);
  }

  return text;
}

// Helper: create a valid same-host owner with alive probe.
async function holdSameHostAlive(stateDirectory: string, key: string): Promise<string> {
  const path = join(stateDirectory, 'locks', key);

  await Deno.mkdir(path, { recursive: true });

  const text = `${JSON.stringify({
    host: Deno.hostname(),
    pid: 424242,
    processStart: 'now',
    operationId: 'same-host-alive',
    token: crypto.randomUUID(),
    acquiredAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  })}\n`;

  await Deno.writeTextFile(join(path, 'owner.json'), text);

  return text;
}

// Helper: check for staging directories under a lock directory.
async function findStagingDirs(stateDirectory: string): Promise<string[]> {
  const names: string[] = [];

  try {
    for await (const entry of Deno.readDir(join(stateDirectory, 'locks'))) {
      if (entry.name.includes('~staging-')) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  return names.sort();
}

// Helper: check for reclaim guards.
async function findReclaimGuards(stateDirectory: string): Promise<string[]> {
  const names: string[] = [];

  try {
    for await (const entry of Deno.readDir(join(stateDirectory, 'locks'))) {
      if (entry.name.includes('~reclaim')) {
        names.push(entry.name);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  return names.sort();
}

Deno.test('a young ownerless lock stays busy (not reclaimed)', async () => {
  const root = await temporaryRoot();

  // Use a long staleAfterMs so the lock doesn't become stale during test execution.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 5_000 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdOwnerlessLock(root, 'registry', 0); // fresh (age = 0)

    const result = await state.update('young-ownerless', (registry) => succeed(registry.revision));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(await lockEntries(root), ['registry']);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('an aged ownerless lock is reclaimed and update succeeds', async () => {
  const root = await temporaryRoot();

  // staleAfterMs = 200ms, so a lock older than 300ms should be reclaimed.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdOwnerlessLock(root, 'registry', 300); // aged

    const result = await state.update('aged-ownerless', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await lockEntries(root), []);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('an aged malformed owner is reclaimed and update succeeds', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdMalformedLock(root, 'registry', 300); // aged

    const result = await state.update('aged-malformed', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await lockEntries(root), []);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a fresh malformed/legacy metadata is not reclaimed', async () => {
  const root = await temporaryRoot();

  // Use a long staleAfterMs so the lock doesn't become stale during test execution.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 5_000 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdMalformedLock(root, 'registry', 0); // fresh

    const result = await state.update('fresh-malformed', (registry) => succeed(registry.revision));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(await lockEntries(root), ['registry']);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('an aged legacy owner is reclaimed and update succeeds', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdLegacyLock(root, 'registry', 300); // aged

    const result = await state.update('aged-legacy', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await lockEntries(root), []);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a fresh legacy metadata is not reclaimed', async () => {
  const root = await temporaryRoot();

  // The grace outlasts the whole wait, so the legacy directory stays fresh throughout.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 5_000 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    const owner = await holdLegacyLockWithToken(root, 'registry');

    const result = await state.update('fresh-legacy', (registry) => succeed(registry.revision));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(await lockEntries(root), ['registry']);
    assertEquals(await Deno.readTextFile(join(root, 'locks', 'registry', 'owner.json')), owner);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('an expired foreign-host lease is reported, never reclaimed', async () => {
  const root = await temporaryRoot();

  // A local probe cannot prove another host's process is gone, so a lapsed lease is not enough.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    const owner = await holdForeignOwner(root, 'registry', 300); // aged

    const result = await state.update('expired-foreign', (registry) => succeed(registry.revision));

    assertEquals(result, {
      success: false,
      errors: ['operation_busy', 'lock_foreign_host:foreign-host.invalid'],
    });

    assertEquals(await exists(join(root, 'registry.json')), false);
    assertEquals(await lockEntries(root), ['registry']);
    assertEquals(await Deno.readTextFile(join(root, 'locks', 'registry', 'owner.json')), owner);
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a fresh foreign lease is not reclaimed', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 5_000 },
    processProbe: () => Promise.resolve('alive'),
  });

  try {
    await holdFreshForeignOwner(root, 'registry'); // fresh (heartbeat within lease)

    const result = await state.update('fresh-foreign', (registry) => succeed(registry.revision));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(await lockEntries(root), ['registry']);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('concurrent reclaimers do not remove a successor', async () => {
  const root = await temporaryRoot();

  // Use a probe that returns 'absent' so stale owners get reclaimed.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    // Create an aged same-host owner (will be reclaimed since probe returns 'absent').
    await holdSameHostAbsent(root, 'registry', 300);

    let active = 0;
    let peak = 0;

    const exclusive = async (value: number) => {
      active += 1;
      peak = Math.max(peak, active);

      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });

      active -= 1;

      return succeed(value);
    };

    // Two concurrent updates should both try to reclaim the same lock.
    const results = await Promise.all([
      state.update('concurrent-1', (registry) => exclusive(registry.revision)),
      state.update('concurrent-2', (registry) => exclusive(registry.revision + 1)),
    ]);

    // Either caller may win the reclaim; the other waits. A removed successor would let both
    // read revision 0 ([0, 1]) and overlap inside the lock.
    const data = results.map((result) => {
      assert(result.success);

      return result.data;
    });

    assertEquals(
      [
        [0, 2],
        [1, 1],
      ].some((order) => order.join() === data.join()),
      true,
      `${data}`,
    );

    assertEquals(peak, 1);
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 2);
    assertEquals(await lockEntries(root), []);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a reclaimer that finds a successor under its guard leaves it intact', async () => {
  const root = await temporaryRoot();
  const lockPath = join(root, 'locks', 'registry');
  const { mkdir } = Deno;
  let successor = '';

  // The stale owner's heartbeat is ancient; the grace outlasts the wait so the successor stays fresh.
  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 5_000 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdSameHostAbsent(root, 'registry', 300);

    // The stale owner is judged reclaimable, then a successor takes over before the re-check.
    Deno.mkdir = async (path, options) => {
      await mkdir(path, options);

      if (String(path) === `${lockPath}~reclaim` && successor === '') {
        await Deno.remove(lockPath, { recursive: true });
        successor = await writeOwner(root, 'registry', {
          operationId: 'successor',
          heartbeatAt: new Date().toISOString(),
        });
      }
    };

    let ran = false;

    const result = await state.update('reclaimer', () => {
      ran = true;

      return succeed(null);
    });

    Deno.mkdir = mkdir;

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(ran, false);
    assertEquals(await Deno.readTextFile(join(lockPath, 'owner.json')), successor);
    assertEquals(await lockEntries(root), ['registry']);
  } finally {
    Deno.mkdir = mkdir;
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a same-host valid owner with alive probe is not reclaimed', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 300, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('alive'), // alive probe = never reclaimed
  });

  try {
    await holdSameHostAlive(root, 'registry'); // alive

    const result = await state.update('same-host-alive', (registry) => succeed(registry.revision));

    assertEquals(result, { success: false, errors: ['operation_busy'] });
    assertEquals(await lockEntries(root), ['registry']);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('a same-host valid owner with absent probe is reclaimed', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'), // absent = reclaimable
  });

  try {
    await holdSameHostAbsent(root, 'registry', 300); // aged + absent

    const result = await state.update('same-host-absent', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    assertEquals(JSON.parse(await Deno.readTextFile(join(root, 'registry.json'))).revision, 1);
    assertEquals(await lockEntries(root), []);
    // No staging directories should remain.
    assertEquals(await findStagingDirs(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('no reclaim guards remain after successful operations', async () => {
  const root = await temporaryRoot();

  const state = createState(root, {
    lockConfig: { lockWaitMs: 500, lockBackoffMs: 20, heartbeatMs: 40, staleAfterMs: 200 },
    processProbe: () => Promise.resolve('absent'),
  });

  try {
    await holdOwnerlessLock(root, 'registry', 300);

    const result = await state.update('no-guards', (registry) => succeed(registry.revision));

    assertEquals(result, { success: true, data: 0, errors: [] });
    // Verify no reclaim guards remain.
    assertEquals(await findReclaimGuards(root), []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
