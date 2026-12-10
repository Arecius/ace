import { assert, assertEquals, assertMatch, assertStringIncludes } from '@std/assert';
import { join } from '@std/path';
import { parse } from '@std/yaml';
import { fail, succeed } from '@/core/operation.ts';
import { renderHuman } from '@/cli/human.ts';
import { createPresenter } from '@/cli/present.ts';
import { plainStyle } from '@/cli/style.ts';
import { exitCode as exitCodeOf, renderEnvelope } from '@/cli/output.ts';
import { runCli } from '@/cli/run.ts';
import { type OutputSource, prefixLines } from '@/infrastructure/process/output.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { createProcessRunner } from '@/infrastructure/process/runner.ts';
import { ManifestSchema } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { shardHeader } from '@/cli/notices.ts';
import { chooseShards } from '@/tasks/lib/chooseShards.ts';
import type { ShardRun } from '@/tasks/shards.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import { readHeld } from '@/slots/queries/held.ts';
import { composeTail, type FakeContainer, fakeStack, outcome } from './helpers/fakeDocker.ts';
import {
  createProject,
  envelope,
  fixtureProjectName,
  runAce,
  testRoot,
} from './helpers/derivedProject.ts';
import { resultOf } from './helpers/result.ts';
import { within as waitFor } from './helpers/deadline.ts';

// ── Harness ───────────────────────────────────────────────────────────────

// Every test has a deadline of its own, so a shard that never ends fails the test, not the run.
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer = 0;

  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });

  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Each test has a slot pool and a temporary folder of its own, never the real ones.
async function withShardFolders(body: (folders: { pool: string; temp: string }) => Promise<void>) {
  await Deno.mkdir(testRoot, { recursive: true });
  const root = await Deno.makeTempDir({ dir: testRoot, prefix: 'shards-' });
  const saved = { pool: Deno.env.get('ACE_SLOTS_DIR'), temp: Deno.env.get('TMPDIR') };
  const folders = { pool: join(root, 'pool'), temp: join(root, 'temp') };

  await Deno.mkdir(folders.temp);
  Deno.env.set('ACE_SLOTS_DIR', folders.pool);
  Deno.env.set('TMPDIR', folders.temp);

  try {
    await body(folders);
  } finally {
    for (const [name, value] of [
      ['ACE_SLOTS_DIR', saved.pool],
      ['TMPDIR', saved.temp],
    ] as const) {
      if (value === undefined) {
        Deno.env.delete(name);
      } else {
        Deno.env.set(name, value);
      }
    }

    await Deno.remove(root, { recursive: true });
  }
}

// One `compose run` as the fake sees it: the step's command, its shard and what it was given.
type RunCall = {
  command: string[];
  shard: number | null;
  shards: number | null;
  environment: Record<string, string>;
  operation: string;
  // The step container's own name (`--name`).
  name: string;
  // The shard limits Compose was given, read while the run was going on.
  limits: unknown;
  limitsPath: string | null;
  linePrefix: string | undefined;
  // The step's own deadline, as the runner was given it.
  timeoutMs: number | null;
  project: string;
  // Compose's own variables for the run, which tell it to ignore the other shards' containers.
  ignoresOrphans: boolean;
  signal: AbortSignal;
};

type ShardStackOptions = {
  capacity?: { cpus: number; memoryBytes: number };
  // What a `compose run` ends with; it may wait, for a test that cancels.
  respond?: (call: RunCall) => Partial<ProcessOutcome> | Promise<Partial<ProcessOutcome>>;
  // The container an ended step leaves appears only this long after its run ended, under the
  // step's own name, as when Docker finishes creating it after its Compose client was ended.
  lateContainerMs?: number;
};

function parseRun(request: ProcessRequest): RunCall {
  const tail = composeTail(request.argv);
  const environment: Record<string, string> = {};
  let operation = '';
  let name = '';
  let index = 1;

  while (tail[index]?.startsWith('-')) {
    const [option, value] = [tail[index], tail[index + 1]];

    if (option === '--name') {
      name = value;
    }

    if (option === '-e') {
      const separator = value.indexOf('=');
      environment[value.slice(0, separator)] = value.slice(separator + 1);
    }

    if (option === '--label' && value.startsWith('dev.ace.operation=')) {
      operation = value.slice('dev.ace.operation='.length);
    }

    index += ['-e', '--label', '--name'].includes(option) ? 2 : 1;
  }

  // The project's own file comes first; a shard's limits come after it.
  const files = request.argv.flatMap((argument, position) =>
    argument === '-f' ? [request.argv[position + 1]] : [],
  );

  const limitsPath = files.find((file) => file.includes('shard-limits-')) ?? null;

  return {
    command: tail.slice(index + 1),
    shard: environment.ACE_SHARD ? Number(environment.ACE_SHARD) : null,
    shards: environment.ACE_SHARDS ? Number(environment.ACE_SHARDS) : null,
    environment,
    operation,
    name,
    limits: limitsPath ? parse(Deno.readTextFileSync(limitsPath)) : null,
    limitsPath,
    linePrefix: request.linePrefix,
    timeoutMs: request.timeoutMs,
    project: request.argv[request.argv.indexOf('--project-name') + 1],
    ignoresOrphans: request.env.COMPOSE_IGNORE_ORPHANS === 'true',
    signal: request.signal,
  };
}

function shardStack(options: ShardStackOptions = {}) {
  const fake = fakeStack();
  const calls: RunCall[] = [];
  const capacity = options.capacity ?? { cpus: 8, memoryBytes: 16 * 1024 ** 3 };

  const runner: ProcessRunner = {
    async run(request): Promise<ProcessOutcome> {
      if (request.executable === 'docker' && request.argv[0] === 'info') {
        return outcome({ stdout: `${JSON.stringify(capacity)}\n` });
      }

      const tail = request.argv[0] === 'compose' ? composeTail(request.argv) : [];

      if (tail[0] !== 'run') {
        return fake.runner.run(request);
      }

      const call = parseRun(request);
      calls.push(call);

      const result = outcome(await (options.respond?.(call) ?? {}));

      // `--rm` removes the container unless the run was interrupted.
      if (result.cancelled || result.timedOut) {
        const late = options.lateContainerMs !== undefined;
        const name = late ? call.name : `${call.operation}-container`;

        const container = {
          name,
          project: call.project,
          service: 'web',
          status: late ? 'created' : 'running',
          hostPorts: {},
          labels: { 'dev.ace.operation': call.operation },
        };

        if (late) {
          fake.appearLater(container, options.lateContainerMs!);
        } else {
          fake.containers.set(name, container);
        }
      }

      return result;
    },
  };

  return { runner, calls, fake };
}

const steps = (calls: RunCall[], shard: number) =>
  calls.filter((call) => call.shard === shard).map((call) => call.command[0]);

const shardTasks = (parallel: string) => [
  'tasks:',
  '  setup: { service: web, argv: [setup] }',
  '  teardown: { service: web, argv: [teardown] }',
  `  test: { service: web, argv: [test], parallel: ${parallel} }`,
];

type ShardData = { task: string; completed: string[]; shards: ShardRun };

function shardsOf(stdout: string): ShardRun {
  const parsed = envelope(stdout) as ReturnType<typeof envelope> & {
    report: { shards?: ShardRun };
  };

  return parsed.result.success
    ? (parsed.result.data as ShardData).shards
    : (parsed.report.shards as ShardRun);
}

// ── How many shards ───────────────────────────────────────────────────────

const parallelOf = (parallel: Record<string, unknown>) => {
  const parsed = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['app'] },
    tasks: { test: { service: 'app', argv: ['test'], parallel } },
  });

  return parsed.tasks.test.parallel!;
};

const free = { cpus: 0, memoryBytes: 0 };
const engine = { cpus: 8, memoryBytes: 16 * 1024 ** 3 };

Deno.test('shards: a fixed count is used as declared', () => {
  assertEquals(
    chooseShards({
      parallel: parallelOf({ shards: 6 }),
      forwarded: [],
      capacity: engine,
      held: { cpus: 8, memoryBytes: 0 },
    }),
    { count: 6, choice: { by: 'fixed' } },
  );
});

Deno.test('shards: auto takes as many as fit in what nobody holds, up to max', () => {
  const parallel = parallelOf({ max: 6, cpus: 1 });

  assertEquals(chooseShards({ parallel, forwarded: [], capacity: engine, held: free }), {
    count: 6,
    choice: { by: 'auto', capacity: engine, held: free },
  });

  const held = { cpus: 4, memoryBytes: 0 };

  assertEquals(chooseShards({ parallel, forwarded: [], capacity: engine, held }), {
    count: 4,
    choice: { by: 'auto', capacity: engine, held },
  });

  // Half cpus add up exactly: 2.5 free cpus fit five half-cpu shards.
  assertEquals(
    chooseShards({
      parallel: parallelOf({ max: 8, cpus: 0.5 }),
      forwarded: [],
      capacity: engine,
      held: { cpus: 5.5, memoryBytes: 0 },
    }).count,
    5,
  );
});

Deno.test('shards: auto never goes below one, even when the pool is full', () => {
  const held = { cpus: 8, memoryBytes: 0 };

  assertEquals(
    chooseShards({ parallel: parallelOf({ cpus: 2 }), forwarded: [], capacity: engine, held }),
    { count: 1, choice: { by: 'auto', capacity: engine, held } },
  );
});

Deno.test('shards: auto is also bound by memory when the shards declare it', () => {
  const capacity = { cpus: 16, memoryBytes: 1024 ** 3 };
  const parallel = parallelOf({ max: 8, cpus: 1, memory: '256m' });

  assertEquals(chooseShards({ parallel, forwarded: [], capacity, held: free }).count, 4);

  const held = { cpus: 0, memoryBytes: 512 * 1024 ** 2 };

  assertEquals(chooseShards({ parallel, forwarded: [], capacity, held }).count, 2);
});

Deno.test('shards: --shards wins over the manifest, and arguments after -- mean one', () => {
  const parallel = parallelOf({ shards: 6 });

  assertEquals(
    chooseShards({ parallel, flag: 2, forwarded: ['a'], capacity: engine, held: free }),
    { count: 2, choice: { by: 'flag' } },
  );

  assertEquals(
    chooseShards({ parallel, forwarded: ['tests/a_test.ts'], capacity: engine, held: free }),
    { count: 1, choice: { by: 'arguments' } },
  );
});

// ── The run ───────────────────────────────────────────────────────────────

Deno.test(
  'ace run: each shard gets its slot, ACE_SHARD and ACE_SHARDS, and its limits file',
  async () => {
    await withShardFolders(async ({ temp }) => {
      const { project } = await createProject(
        'shards-fixed',
        shardTasks(
          '{ shards: 3, cpus: 0.5, memory: 64m, shardSetup: setup, shardTeardown: teardown }',
        ),
      );

      const stack = shardStack();

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      assertEquals(code, 0, stdout);

      for (const shard of [1, 2, 3]) {
        assertEquals(steps(stack.calls, shard), ['setup', 'test', 'teardown']);
      }

      const tests = stack.calls.filter((call) => call.command[0] === 'test');

      assertEquals(tests.map(({ shard, shards }) => [shard, shards]).sort(), [
        [1, 3],
        [2, 3],
        [3, 3],
      ]);

      for (const call of tests) {
        assertEquals(call.limits, {
          services: {
            web: {
              cpus: 0.5,
              mem_limit: 67108864,
              deploy: { resources: { limits: { cpus: '0.5', memory: '67108864' } } },
            },
          },
        });

        assertEquals(call.linePrefix, `[${call.shard}/3] `);
      }

      // Setup and teardown run in the service as written: no limits of their own, marked lines.
      for (const call of stack.calls.filter((entry) => entry.command[0] !== 'test')) {
        assertEquals(call.limitsPath, null);
        assertEquals(call.linePrefix, `[${call.shard}/3 ${call.command[0]}] `);
      }

      // The shards' containers run side by side in one Compose project: none is an orphan.
      assert(stack.calls.every((call) => call.ignoresOrphans));

      // Each container is labelled for its own step, so ending one never ends another.
      assertEquals(new Set(stack.calls.map((call) => call.operation)).size, 9);

      // The limits files are gone and nothing else was left in the temporary folder.
      assertEquals([...Deno.readDirSync(temp)], []);

      const shards = shardsOf(stdout);

      assertEquals(shards.count, 3);
      assertEquals(shards.choice, { by: 'fixed' });
      assertEquals(
        shards.results.map(({ shard, result, exitCode }) => ({ shard, result, exitCode })),
        [
          { shard: 1, result: 'ok', exitCode: 0 },
          { shard: 2, result: 'ok', exitCode: 0 },
          { shard: 3, result: 'ok', exitCode: 0 },
        ],
      );
    });
  },
);

Deno.test('ace run: auto counts the cpus another run holds now', async () => {
  await withShardFolders(async ({ pool }) => {
    const { project } = await createProject(
      'shards-auto',
      shardTasks('{ shards: auto, max: 4, cpus: 2 }'),
    );

    const other = await resultOf(() =>
      Acquire.execute({ dir: pool, cpus: 2, capacity: { cpus: 64 } }),
    );

    assert(other.success);

    try {
      // Twelve engine cpus make a pool of nine: room for three more shards of two.
      const stack = shardStack({ capacity: { cpus: 12, memoryBytes: 1024 ** 3 } });

      const { code, stdout, stderr } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      assertEquals(code, 0, stdout + stderr);

      const shards = shardsOf(stdout);

      assertEquals(shards.count, 3);
      assertEquals(shards.choice, {
        by: 'auto',
        capacity: { cpus: 9, memoryBytes: 1024 ** 3 },
        held: { cpus: 2, memoryBytes: 0 },
      });

      assertEquals(stack.calls.filter((call) => call.command[0] === 'test').length, 3);
    } finally {
      await other.data.release();
    }
  });
});

Deno.test('ace run: the plain-text header says how the count was chosen', async () => {
  await withShardFolders(async ({ pool }) => {
    const { project } = await createProject(
      'shards-header',
      shardTasks('{ shards: auto, max: 6, cpus: 1 }'),
    );

    const other = await resultOf(() =>
      Acquire.execute({ dir: pool, cpus: 2, capacity: { cpus: 64 } }),
    );

    assert(other.success);

    try {
      const { code, stdout, stderr } = await within(
        20000,
        runAce({ args: ['run', 'test'], cwd: project, runner: shardStack().runner }),
      );

      assertEquals(code, 0, stdout + stderr);
      // The fake engine's eight cpus make a pool of six.
      assertStringIncludes(stderr, 'test  4 shards (auto: 6 CPUs, 2 held by other runs)\n');
    } finally {
      await other.data.release();
    }
  });
});

Deno.test('the header names each way the count is chosen, and memory when it is budgeted', () => {
  const gib = 1024 ** 3;

  assertEquals(shardHeader('test', 2, { by: 'flag' }, null), 'test  2 shards (--shards 2)');
  assertEquals(
    shardHeader('test', 1, { by: 'arguments' }, null),
    'test  1 shard (arguments after --)',
  );

  assertEquals(shardHeader('test', 3, { by: 'fixed' }, null), 'test  3 shards (set in ace.yaml)');
  assertEquals(
    shardHeader(
      'test',
      2,
      {
        by: 'auto',
        capacity: { cpus: 16, memoryBytes: gib },
        held: { cpus: 0, memoryBytes: gib / 2 },
      },
      gib / 4,
    ),
    'test  2 shards (auto: 16 CPUs; 1g memory, 512m held by other runs)',
  );
});

Deno.test(
  'ace run --shards N wins; zero, text and a task without parallel are refused',
  async () => {
    await withShardFolders(async () => {
      const { project } = await createProject('shards-flag', [
        ...shardTasks('{ shards: 6 }'),
        '  lint: { service: web, argv: [lint] }',
      ]);

      const stack = shardStack();

      const { code, stdout } = await within(
        20000,
        runAce({
          args: ['run', 'test', '--shards', '2', '--json'],
          cwd: project,
          runner: stack.runner,
        }),
      );

      assertEquals(code, 0, stdout);
      assertEquals(shardsOf(stdout).count, 2);
      assertEquals(shardsOf(stdout).choice, { by: 'flag' });
      assertEquals(stack.calls.length, 2);

      for (const value of ['0', '65', 'two', '-1']) {
        const refused = await runAce({
          args: ['run', 'test', '--shards', value, '--json'],
          cwd: project,
          runner: shardStack().runner,
        });

        assertEquals(refused.code, 2, value);
        assertEquals(envelope(refused.stdout).result.errors, [{ id: 'arguments_invalid' }], value);
      }

      const plain = await runAce({
        args: ['run', 'lint', '--shards', '2', '--json'],
        cwd: project,
        runner: shardStack().runner,
      });

      assertEquals(plain.code, 2);
      assertEquals(envelope(plain.stdout).result.errors, [{ id: 'task_shards_invalid' }]);

      const elsewhere = await runAce({
        args: ['status', '--shards', '2', '--json'],
        cwd: project,
        runner: shardStack().runner,
      });

      assertEquals(envelope(elsewhere.stdout).result.errors, [{ id: 'arguments_invalid' }]);
    });
  },
);

Deno.test('ace run: arguments after -- run one shard with those arguments', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject('shards-arguments', [
      'tasks:',
      '  test: { service: web, argv: [test], forwardArgs: append, parallel: { shards: 4 } }',
    ]);

    const stack = shardStack();

    const { code, stdout } = await within(
      20000,
      runAce({
        args: ['run', 'test', '--json', '--', 'tests/a_test.ts'],
        cwd: project,
        runner: stack.runner,
      }),
    );

    assertEquals(code, 0, stdout);
    assertEquals(shardsOf(stdout).choice, { by: 'arguments' });
    assertEquals(
      stack.calls.map(({ command, shard, shards }) => ({ command, shard, shards })),
      [{ command: ['test', 'tests/a_test.ts'], shard: 1, shards: 1 }],
    );
  });
});

Deno.test('ace run: one shard uses the same flow, setup and teardown included', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject(
      'shards-one',
      shardTasks('{ shards: 1, shardSetup: setup, shardTeardown: teardown }'),
    );

    const stack = shardStack();

    const { code, stdout } = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(code, 0, stdout);
    assertEquals(steps(stack.calls, 1), ['setup', 'test', 'teardown']);
    assertEquals(stack.calls[1].linePrefix, '[1/1] ');
  });
});

Deno.test('ace run: a failed shard does not stop the others and every teardown runs', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject(
      'shards-failed',
      shardTasks('{ shards: 3, shardSetup: setup, shardTeardown: teardown }'),
    );

    const stack = shardStack({
      respond: ({ command, shard }) =>
        command[0] === 'test' && shard === 2 ? { exitCode: 1 } : {},
    });

    const json = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(json.code, 5, json.stdout);
    assertEquals(envelope(json.stdout).result.errors, [{ id: 'task_shard_failed' }]);

    for (const shard of [1, 2, 3]) {
      assertEquals(steps(stack.calls, shard), ['setup', 'test', 'teardown']);
    }

    assertEquals(
      shardsOf(json.stdout).results.map(({ result, exitCode }) => [result, exitCode]),
      [
        ['ok', 0],
        ['failed', 1],
        ['ok', 0],
      ],
    );

    const human = await within(
      20000,
      runAce({
        args: ['run', 'test'],
        cwd: project,
        runner: shardStack({
          respond: ({ command, shard }) =>
            command[0] === 'test' && shard === 2 ? { exitCode: 1 } : {},
        }).runner,
      }),
    );

    assertEquals(human.code, 5);
    assertMatch(human.stdout, /^ {2}shard +result +exit +time +slot wait$/m);
    assertMatch(human.stdout, /^ {2}2\/3 +failed +1 +\d+s +0s$/m);
    assertMatch(human.stdout, /^test failed: shard 2\/3 \(exit 1\)\. \d+s total$/m);
    assertStringIncludes(human.stdout, 'task_shard_failed: ');
  });
});

Deno.test('ace run: a failed setup skips its shard but still runs its teardown', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject(
      'shards-setup-failed',
      shardTasks('{ shards: 2, shardSetup: setup, shardTeardown: teardown }'),
    );

    const stack = shardStack({
      respond: ({ command, shard }) =>
        command[0] === 'setup' && shard === 1 ? { exitCode: 3 } : {},
    });

    const { code, stdout } = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(code, 5, stdout);
    assertEquals(steps(stack.calls, 1), ['setup', 'teardown']);
    assertEquals(steps(stack.calls, 2), ['setup', 'test', 'teardown']);
    assertEquals(
      shardsOf(stdout).results.map(({ result, exitCode }) => [result, exitCode]),
      [
        ['setup_failed', 3],
        ['ok', 0],
      ],
    );
  });
});

Deno.test('ace run: a failed teardown fails the run', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject(
      'shards-teardown-failed',
      shardTasks('{ shards: 2, shardTeardown: teardown }'),
    );

    const stack = shardStack({
      respond: ({ command, shard }) =>
        command[0] === 'teardown' && shard === 2 ? { exitCode: 2 } : {},
    });

    const { code, stdout } = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(code, 5, stdout);
    assertEquals(envelope(stdout).result.errors, [{ id: 'task_shard_failed' }]);
    assertEquals(
      shardsOf(stdout).results.map(({ result, exitCode }) => [result, exitCode]),
      [
        ['ok', 0],
        ['teardown_failed', 2],
      ],
    );
  });
});

Deno.test('ace run: a failed dependsOn starts no shard and fails as a shard run', async () => {
  await withShardFolders(async () => {
    const tasks = (shards: string) => [
      'tasks:',
      '  prepare: { service: web, argv: [prepare] }',
      '  setup: { service: web, argv: [setup] }',
      '  teardown: { service: web, argv: [teardown] }',
      '  test:',
      '    service: web',
      '    argv: [test]',
      '    dependsOn: [prepare]',
      `    parallel: { shards: ${shards}, shardSetup: setup, shardTeardown: teardown }`,
    ];

    const failing = () =>
      shardStack({ respond: ({ command }) => (command[0] === 'prepare' ? { exitCode: 2 } : {}) });

    const { project } = await createProject('shards-depends-failed', tasks('3'));
    const stack = failing();

    const json = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(json.code, 5, json.stdout);
    assertEquals(envelope(json.stdout).result.errors, [
      { id: 'task_shard_failed' },
      { id: 'task_failed' },
    ]);

    assertEquals(
      stack.calls.map(({ command }) => command[0]),
      ['prepare'],
    );

    assertEquals(shardsOf(json.stdout), {
      task: 'test',
      count: 3,
      choice: { by: 'fixed' },
      cpus: 1,
      memoryBytes: null,
      durationMs: 0,
      results: [],
      notStarted: { reason: 'dependency_failed', task: 'prepare' },
    });

    const human = await within(
      20000,
      runAce({ args: ['run', 'test'], cwd: project, runner: failing().runner }),
    );

    assertEquals(human.code, 5);
    assertStringIncludes(
      human.stdout,
      'test failed: no shard started, because dependsOn task prepare failed.\n',
    );

    assertStringIncludes(human.stdout, 'task_shard_failed: ');

    // The exit code of prepare is said once, under task_failed, not under both errors.
    assertEquals(human.stdout.split('Exited with code 2.').length - 1, 1, human.stdout);
    assertMatch(human.stdout, /^task_failed: .*\n {2}Exited with code 2\.$/m);

    // With auto the count needs the engine and the pool, which a run that stops here never asks.
    const auto = await createProject('shards-depends-auto', tasks('auto'));

    const automatic = await within(
      20000,
      runAce({ args: ['run', 'test', '--json'], cwd: auto.project, runner: failing().runner }),
    );

    assertEquals(automatic.code, 5, automatic.stdout);
    const run = shardsOf(automatic.stdout);
    assertEquals([run.count, run.choice, run.results], [null, null, []]);
  });
});

Deno.test('ace run: a cancel ends every shard container and still runs the teardowns', async () => {
  await withShardFolders(async ({ temp }) => {
    const { project } = await createProject(
      'shards-cancelled',
      shardTasks('{ shards: 3, shardSetup: setup, shardTeardown: teardown }'),
    );

    const controller = new AbortController();
    let started = 0;

    // Each shard's task runs until the cancel reaches it; the cancel comes once all three run.
    const stack = shardStack({
      respond: ({ command, signal }) => {
        if (command[0] !== 'test') {
          return signal.aborted ? { cancelled: true, exitCode: null } : {};
        }

        started += 1;

        if (started === 3) {
          controller.abort();
        }

        return new Promise((resolve) => {
          const end = () => resolve({ cancelled: true, exitCode: null });

          if (signal.aborted) {
            end();
          } else {
            signal.addEventListener('abort', end, { once: true });
          }
        });
      },
    });

    const { code, stdout } = await within(
      20000,
      runAce({
        args: ['run', 'test', '--json'],
        cwd: project,
        runner: stack.runner,
        signal: controller.signal,
      }),
    );

    assertEquals(code, 130, stdout);
    assertEquals(envelope(stdout).result.errors, [
      { id: 'task_shard_failed' },
      { id: 'operation_cancelled' },
    ]);

    for (const shard of [1, 2, 3]) {
      assertEquals(steps(stack.calls, shard), ['setup', 'test', 'teardown']);
    }

    // The teardowns ran on a signal the cancel did not reach.
    for (const call of stack.calls.filter((entry) => entry.command[0] === 'teardown')) {
      assert(!call.signal.aborted);
    }

    // Every interrupted shard container was removed, and nothing else.
    assertEquals(
      [...stack.fake.containers.keys()].filter((name) => name.endsWith('-container')),
      [],
    );

    assertEquals(
      shardsOf(stdout).results.map(({ result }) => result),
      ['cancelled', 'cancelled', 'cancelled'],
    );

    assertEquals([...Deno.readDirSync(temp)], []);
  });
});

// A task step that runs until it is ended: by its signal (a cancel or the run's deadline), by its
// own timeout as the real runner would, or by the fixture's deadline of 10 s at the latest.
function runUntilEnded({ signal, timeoutMs }: RunCall): Promise<Partial<ProcessOutcome>> {
  return new Promise((resolve) => {
    const timers: number[] = [];
    const listening = new AbortController();

    const end = (result: Partial<ProcessOutcome>) => {
      timers.forEach(clearTimeout);
      listening.abort();
      resolve(result);
    };

    if (signal.aborted) {
      end({ cancelled: true, exitCode: null });

      return;
    }

    signal.addEventListener('abort', () => end({ cancelled: true, exitCode: null }), {
      once: true,
      signal: listening.signal,
    });

    timers.push(setTimeout(() => end({ timedOut: true, exitCode: null }), timeoutMs ?? 10000));
    timers.push(setTimeout(() => end({ exitCode: 0 }), 10000));
  });
}

Deno.test(
  'ace run: the task timeout ends every running shard, and teardowns still run',
  async () => {
    await withShardFolders(async ({ temp }) => {
      const tasks = (parallel: string) => [
        'tasks:',
        '  setup: { service: web, argv: [setup] }',
        '  teardown: { service: web, argv: [teardown] }',
        `  test: { service: web, argv: [test], timeoutSeconds: 1, parallel: ${parallel} }`,
      ];

      const respond = (call: RunCall) => (call.command[0] === 'test' ? runUntilEnded(call) : {});

      // Three shards that all run end together when the deadline comes.
      const { project } = await createProject(
        'shards-deadline',
        tasks('{ shards: 3, cpus: 0.5, shardSetup: setup, shardTeardown: teardown }'),
      );

      const stack = shardStack({ respond });
      const started = performance.now();

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      const elapsed = performance.now() - started;

      assertEquals(code, 124, stdout);
      assertEquals(envelope(stdout).result.errors, [
        { id: 'task_shard_failed' },
        { id: 'operation_timeout' },
      ]);

      assert(elapsed < 4000, `the run took ${elapsed} ms`);

      for (const shard of [1, 2, 3]) {
        assertEquals(steps(stack.calls, shard), ['setup', 'test', 'teardown']);
      }

      // The deadline ended each task step; the teardowns ran on a signal it did not reach.
      for (const call of stack.calls.filter(({ command }) => command[0] !== 'setup')) {
        assertEquals(call.signal.aborted, call.command[0] === 'test', call.command[0]);
      }

      assertEquals(
        [...stack.fake.containers.keys()].filter((name) => name.endsWith('-container')),
        [],
      );

      assertEquals(
        shardsOf(stdout).results.map(({ result, exitCode, errors }) => [result, exitCode, errors]),
        [
          ['timed_out', null, [{ id: 'operation_timeout' }]],
          ['timed_out', null, [{ id: 'operation_timeout' }]],
          ['timed_out', null, [{ id: 'operation_timeout' }]],
        ],
      );

      assertEquals([...Deno.readDirSync(temp)], []);

      // With room for one shard at a time, the second waits for the first to end: its wait is not
      // its work, so its own deadline starts once it holds the slot, and it runs all its steps.
      const narrow = await createProject(
        'shards-deadline-wait',
        tasks('{ shards: 2, cpus: 1, shardSetup: setup, shardTeardown: teardown }'),
      );

      const queued = shardStack({ respond, capacity: { cpus: 1, memoryBytes: 1024 ** 3 } });

      const human = await within(
        20000,
        runAce({ args: ['run', 'test'], cwd: narrow.project, runner: queued.runner }),
      );

      assertEquals(human.code, 124, human.stdout + human.stderr);

      // Both shards ask for the one slot at once; either may get it first.
      const first = queued.calls[0].shard!;
      const second = first === 1 ? 2 : 1;
      assertEquals(steps(queued.calls, first), ['setup', 'test', 'teardown']);
      assertEquals(steps(queued.calls, second), ['setup', 'test', 'teardown']);

      const firstTeardown = queued.calls.findIndex(
        ({ shard, command }) => shard === first && command[0] === 'teardown',
      );

      const secondSetup = queued.calls.findIndex(
        ({ shard, command }) => shard === second && command[0] === 'setup',
      );

      assert(firstTeardown < secondSetup, 'the second shard started before the first released');
      assertMatch(human.stdout, new RegExp(`^ {2}${first}/2 +timed out +- +\\d+s +0s$`, 'm'));
      assertMatch(
        human.stdout,
        new RegExp(`^ {2}${second}/2 +timed out +- +\\d+s +[1-9]\\d*s$`, 'm'),
      );

      assertMatch(
        human.stdout,
        /^test failed: shard 1\/2 \(timed out\), shard 2\/2 \(timed out\)\. \d+s total$/m,
      );
    });
  },
);

Deno.test(
  'ace run: a shard container Docker finishes creating after its step ended is still removed',
  async () => {
    await withShardFolders(async () => {
      const { project } = await createProject('shards-late-container', [
        'tasks:',
        '  setup: { service: web, argv: [setup] }',
        '  teardown: { service: web, argv: [teardown] }',
        '  test:',
        '    service: web',
        '    argv: [test]',
        '    timeoutSeconds: 1',
        '    parallel: { shards: 2, cpus: 0.5, shardSetup: setup, shardTeardown: teardown }',
      ]);

      // Docker was still creating each task container when the deadline ended its Compose
      // client: the container shows up only after the step's own cleanup looked, by the teardown.
      const stack = shardStack({
        respond: (call) => {
          if (call.command[0] === 'test') {
            return runUntilEnded(call);
          }

          if (call.command[0] === 'teardown') {
            const operation = call.operation.replace(/-teardown$/, '');

            stack.fake.containers.set(`${operation}-late`, {
              name: `${operation}-late`,
              project: call.project,
              service: 'web',
              status: 'created',
              hostPorts: {},
              labels: { 'dev.ace.operation': operation },
            });
          }

          return {};
        },
      });

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      assertEquals(code, 124, stdout);
      assertEquals(envelope(stdout).result.errors, [
        { id: 'task_shard_failed' },
        { id: 'operation_timeout' },
      ]);

      assertEquals(
        [...stack.fake.containers.keys()].filter((name) => name.endsWith('-late')),
        [],
      );
    });
  },
);

Deno.test(
  'ace run: the task deadline ends every shard in its setup, and teardowns still run on their own',
  async () => {
    await withShardFolders(async ({ pool, temp }) => {
      const { project } = await createProject('shards-deadline-setup', [
        'tasks:',
        '  setup: { service: web, argv: [setup] }',
        '  teardown: { service: web, argv: [teardown], timeoutSeconds: 7 }',
        '  test:',
        '    service: web',
        '    argv: [test]',
        '    timeoutSeconds: 1',
        '    parallel: { shards: 2, cpus: 0.5, shardSetup: setup, shardTeardown: teardown }',
      ]);

      // Each setup runs until it is stopped; the deadline comes while both are still in it.
      const stack = shardStack({
        respond: (call) => (call.command[0] === 'setup' ? runUntilEnded(call) : {}),
      });

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      assertEquals(code, 124, stdout);
      assertEquals(envelope(stdout).result.errors, [
        { id: 'task_shard_failed' },
        { id: 'operation_timeout' },
      ]);

      for (const shard of [1, 2]) {
        assertEquals(steps(stack.calls, shard), ['setup', 'teardown']);
      }

      // The teardowns ran under their own timeout, on a signal the deadline did not reach.
      for (const call of stack.calls.filter(({ command }) => command[0] === 'teardown')) {
        assertEquals([call.timeoutMs, call.signal.aborted], [7000, false]);
      }

      assertEquals(
        shardsOf(stdout).results.map(({ result, exitCode, errors }) => [result, exitCode, errors]),
        [
          ['timed_out', null, [{ id: 'operation_timeout' }]],
          ['timed_out', null, [{ id: 'operation_timeout' }]],
        ],
      );

      // No lease is left in the pool and no limits file in the temporary folder.
      assertEquals(await readHeld(pool), { cpus: 0, memoryBytes: 0 });
      assertEquals(
        [...Deno.readDirSync(pool)].filter(({ name }) => name.startsWith('h-')),
        [],
      );

      assertEquals([...Deno.readDirSync(temp)], []);
      assertEquals(
        [...stack.fake.containers.keys()].filter((name) => name.endsWith('-container')),
        [],
      );
    });
  },
);

Deno.test(
  'ace run: a shard container Docker creates 4 seconds after its step ended is still removed',
  async () => {
    await withShardFolders(async () => {
      const { project } = await createProject('shards-late-named', [
        'tasks:',
        '  test:',
        '    service: web',
        '    argv: [test]',
        '    timeoutSeconds: 1',
        '    parallel: { shards: 2, cpus: 0.5 }',
      ]);

      const stack = shardStack({ respond: runUntilEnded, lateContainerMs: 4000 });

      const { code, stdout } = await within(
        30000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      await stack.fake.settled();

      const names = stack.calls.map(({ name }) => name);

      assertEquals(code, 124, stdout);
      assertEquals(envelope(stdout).result.errors, [
        { id: 'task_shard_failed' },
        { id: 'operation_timeout' },
      ]);

      assertEquals(new Set(names).size, 2);
      assertEquals(
        names.filter((name) => stack.fake.containers.has(name)),
        [],
      );
    });
  },
);

Deno.test(
  "ace run: the shard sweep leaves other runs', other projects' and unlabelled containers",
  async () => {
    await withShardFolders(async () => {
      const { project } = await createProject('shards-sweep-foreign', [
        'tasks:',
        '  teardown: { service: web, argv: [teardown] }',
        '  test:',
        '    service: web',
        '    argv: [test]',
        '    timeoutSeconds: 1',
        '    parallel: { shards: 2, cpus: 0.5, shardTeardown: teardown }',
      ]);

      const planted: string[] = [];
      const containers = new Map<string, FakeContainer>();

      const plant = (name: string, owner: string, labels: Record<string, string>) => {
        planted.push(name);
        containers.set(name, {
          name,
          project: owner,
          service: 'web',
          status: 'running',
          hostPorts: {},
          labels,
        });
      };

      const stack = shardStack({
        respond: (call) => {
          if (call.command[0] === 'test') {
            const run = call.operation.replace(/-\d+$/, '');

            // A label this shard's starts with (the run's own, without a shard), another
            // project's container with this shard's label, another run's and an unlabelled one.
            plant(`${call.operation}-similar`, call.project, { 'dev.ace.operation': run });
            plant(`${call.operation}-elsewhere`, 'ace-other', {
              'dev.ace.operation': call.operation,
            });

            plant(`${call.operation}-other-run`, call.project, {
              'dev.ace.operation': `00000000-0000-4000-8000-00000000000${call.shard}-${call.shard}`,
            });

            plant(`${call.operation}-unlabelled`, call.project, {});

            for (const [name, container] of containers) {
              stack.fake.containers.set(name, container);
            }

            return runUntilEnded(call);
          }

          // This shard's own container, which shows up only after its step's cleanup looked.
          const operation = call.operation.replace(/-teardown$/, '');

          stack.fake.containers.set(`${operation}-late`, {
            name: `${operation}-late`,
            project: call.project,
            service: 'web',
            status: 'created',
            hostPorts: {},
            labels: { 'dev.ace.operation': operation },
          });

          return {};
        },
      });

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      assertEquals(code, 124, stdout);
      assertEquals(planted.length, 8);
      assertEquals(
        planted.filter((name) => stack.fake.containers.has(name)),
        planted,
      );

      assertEquals(
        [...stack.fake.containers.keys()].filter(
          (name) => name.endsWith('-late') || name.endsWith('-container'),
        ),
        [],
      );
    });
  },
);

// Pinned as it is today: the sweep checks the project and the operation label, nothing else.
Deno.test(
  "ace run: the shard sweep removes a container with the shard's label that is marked as a stand-in",
  async () => {
    await withShardFolders(async () => {
      const { project } = await createProject('shards-sweep-standin', [
        'tasks:',
        '  teardown: { service: web, argv: [teardown] }',
        '  test:',
        '    service: web',
        '    argv: [test]',
        '    timeoutSeconds: 1',
        '    parallel: { shards: 2, cpus: 0.5, shardTeardown: teardown }',
      ]);

      const planted: string[] = [];

      const stack = shardStack({
        respond: (call) => {
          if (call.command[0] === 'test') {
            return runUntilEnded(call);
          }

          // Shows up only after the step's own cleanup looked, as the sweep's late container does.
          const operation = call.operation.replace(/-teardown$/, '');

          for (const [suffix, labels] of [
            ['late', {}],
            ['standin', { 'dev.ace.standin': 'true' }],
          ] as const) {
            planted.push(`cid-${operation}-${suffix}`);
            stack.fake.containers.set(`${operation}-${suffix}`, {
              name: `${operation}-${suffix}`,
              project: call.project,
              service: 'web',
              status: 'created',
              hostPorts: {},
              labels: { 'dev.ace.operation': operation, ...labels },
            });
          }

          return {};
        },
      });

      const { code, stdout } = await within(
        20000,
        runAce({ args: ['run', 'test', '--json'], cwd: project, runner: stack.runner }),
      );

      const removed = stack.fake.requests
        .filter(({ argv }) => argv[0] === 'rm')
        .map(({ argv }) => argv.join(' '));

      assertEquals(code, 124, stdout);
      assertEquals(planted.length, 4);
      assertEquals(
        removed.filter((argv) => /-(late|standin)$/.test(argv)).sort(),
        planted.map((id) => `rm --force ${id}`).sort(),
      );

      assertEquals(
        [...stack.fake.containers.keys()].filter((name) => !name.endsWith('-1')),
        [],
      );
    });
  },
);

Deno.test('ace run: a shard that waits for slots says so on its own line', async () => {
  await withShardFolders(async ({ pool }) => {
    const { project } = await createProject('shards-wait', shardTasks('{ shards: 1, cpus: 2 }'));

    // Another project's run holds all six cpus of the pool until the waiting line appears.
    const other = await resultOf(() =>
      Acquire.execute({
        dir: pool,
        cpus: 6,
        capacity: { cpus: 64 },
        owner: { stack: 'other-project', task: 'e2e' },
      }),
    );

    assert(other.success);

    let stderr = '';

    const code = await within(
      20000,
      runCli({
        args: ['run', 'test'],
        cwd: project,
        environment: {},
        stdout: () => {},
        stderr: (text) => {
          stderr += text;

          if (stderr.includes('waiting')) {
            other.data.release();
          }
        },
        runner: shardStack().runner,
        probe: () => Promise.resolve(true),
        holdsTerminal: () => Promise.resolve(false),
      }),
    );

    await other.data.release();

    assertEquals(code, 0, stderr);
    assertStringIncludes(
      stderr,
      '[1/1] waiting for a machine slot: 6 of 6 CPUs held by other-project/e2e\n',
    );
  });
});

// ── Output ────────────────────────────────────────────────────────────────

Deno.test('shard output: each line is prefixed, partial lines wait for their end', async () => {
  const written: Array<[OutputSource, string]> = [];

  const sink = prefixLines(
    {
      write: (bytes, source) =>
        Promise.resolve(written.push([source, new TextDecoder().decode(bytes)])),
      close: () => Promise.resolve(),
    },
    '[2/6] ',
  );

  const encode = (text: string) => new TextEncoder().encode(text);

  await sink.write(encode('one\ntw'), 'stdout');
  await sink.write(encode('o\n'), 'stdout');
  await sink.write(encode('oops'), 'stderr');
  await sink.close!('stdout');
  await sink.close!('stderr');

  assertEquals(written, [
    ['stdout', '[2/6] one\n'],
    ['stdout', '[2/6] two\n'],
    ['stderr', '[2/6] oops\n'],
  ]);
});

Deno.test('shard output: blank lines at the end of a step are dropped, not prefixed', async () => {
  const written: string[] = [];

  const sink = prefixLines(
    {
      write: (bytes) => Promise.resolve(written.push(new TextDecoder().decode(bytes))),
      close: () => Promise.resolve(),
    },
    '[2/3] ',
  );

  const encode = (text: string) => new TextEncoder().encode(text);

  // A blank line between two lines is kept; the blank lines a failed step ends with are not.
  await sink.write(encode('one\n\ntwo\n'), 'stdout');
  await sink.write(encode('\n\n'), 'stdout');
  await sink.close!('stdout');
  await sink.write(encode('boom\n\n'), 'stderr');
  await sink.close!('stderr');

  assertEquals(written, ['[2/3] one\n', '[2/3] \n', '[2/3] two\n', '[2/3] boom\n']);
});

Deno.test('shard output: a real child is prefixed on both streams', async () => {
  const written: Record<OutputSource, string> = { stdout: '', stderr: '' };

  const runner = createProcessRunner({
    sink: {
      write: (bytes, source) => {
        written[source] += new TextDecoder().decode(bytes);

        return Promise.resolve();
      },
    },
  });

  await within(
    10000,
    runner.run({
      executable: '/bin/sh',
      argv: ['-c', 'printf "a\\nb"; printf "c\\n" >&2'],
      cwd: testRoot,
      env: {},
      stdin: 'closed',
      output: 'stream',
      timeoutMs: 5000,
      signal: new AbortController().signal,
      linePrefix: '[1/2] ',
    }),
  );

  assertEquals(written, { stdout: '[1/2] a\n[1/2] b\n', stderr: '[1/2] c\n' });
});

Deno.test('shard output: Compose progress lines are still tidied after the prefix', async () => {
  let stderr = '';

  const sink = createPresenter({
    json: false,
    raw: false,
    logs: false,
    styles: { stdout: plainStyle, stderr: plainStyle },
    stdout: () => {},
    stderr: (text) => {
      stderr += text;
    },
  });

  const line = ' Container ace-shop-default-6f4b3eaf-web-run-083c06957aa6 Created \n';

  await sink.write(
    new TextEncoder().encode(`[1/3] ${line}[2/3 setup] ${line}[3/3] said\n`),
    'stderr',
  );

  assertEquals(
    stderr,
    '[1/3]   ✓ web (task)  created\n[2/3 setup]   ✓ web (task)  created\n[3/3] said\n',
  );
});

const sampleRun: ShardRun = {
  task: 'test',
  count: 6,
  choice: { by: 'auto', capacity: { cpus: 8, memoryBytes: 0 }, held: { cpus: 2, memoryBytes: 0 } },
  cpus: 1,
  memoryBytes: null,
  durationMs: 67000,
  results: [
    { shard: 1, result: 'ok', exitCode: 0, durationMs: 41000, slotWaitMs: 0, errors: [] },
    { shard: 2, result: 'ok', exitCode: 0, durationMs: 52000, slotWaitMs: 0, errors: [] },
    { shard: 3, result: 'cancelled', exitCode: null, durationMs: 3000, slotWaitMs: 0, errors: [] },
    {
      shard: 4,
      result: 'failed',
      exitCode: 1,
      durationMs: 62000,
      slotWaitMs: 5000,
      errors: [{ id: 'task_failed' }],
    },
    {
      shard: 5,
      result: 'setup_failed',
      exitCode: 2,
      durationMs: 1000,
      slotWaitMs: 0,
      errors: [{ id: 'task_failed' }],
    },
    {
      shard: 6,
      result: 'teardown_failed',
      exitCode: 4,
      durationMs: 9000,
      slotWaitMs: 0,
      errors: [{ id: 'task_failed' }],
    },
  ],
};

Deno.test('shard summary: a table per shard, then a total line', () => {
  const rendered = renderEnvelope(
    {
      schemaVersion: 2,
      invocationId: 'i',
      projectId: 'shop',
      workspace: 'default',
      operation: 'Tasks.Run',
      result: fail('task_shard_failed'),
      report: { shards: sampleRun },
    },
    false,
  );

  assertEquals(
    rendered,
    [
      '  shard  result           exit  time   slot wait',
      '  1/6    ok               0     41s    0s',
      '  2/6    ok               0     52s    0s',
      '  3/6    cancelled        -     3s     0s',
      '  4/6    failed           1     1m02s  5s',
      '  5/6    setup failed     2     1s     0s',
      '  6/6    teardown failed  4     9s     0s',
      'test failed: shard 3/6 (cancelled), shard 4/6 (exit 1), shard 5/6 (setup failed), ' +
        'shard 6/6 (teardown failed). 1m07s total',
      "task_shard_failed: A dependsOn task, a shard, its setup or its teardown failed. See the lines above and the shard's output.",
      '',
    ].join('\n'),
  );

  const ok: ShardRun = {
    ...sampleRun,
    count: 2,
    results: sampleRun.results.slice(0, 2).map((entry) => ({ ...entry })),
  };

  assertEquals(
    renderHuman({
      schemaVersion: 2,
      invocationId: 'i',
      projectId: 'shop',
      workspace: 'default',
      operation: 'Tasks.Run',
      result: succeed({ task: 'test', completed: ['test'], shards: ok }),
      report: {},
    }),
    [
      '  shard  result  exit  time  slot wait',
      '  1/2    ok      0     41s   0s',
      '  2/2    ok      0     52s   0s',
      'test ok: 2 shards. 1m07s total',
      '',
    ].join('\n'),
  );

  // A task that runs once still prints nothing more than its own output.
  assertEquals(
    renderHuman({
      schemaVersion: 2,
      invocationId: 'i',
      projectId: 'shop',
      workspace: 'default',
      operation: 'Tasks.Run',
      result: succeed({ task: 'lint', completed: ['lint'] }),
      report: {},
    }),
    '',
  );
});

Deno.test('task_shard_failed exits like a failed task', () => {
  assertEquals(exitCodeOf(fail('task_shard_failed')), 5);
  assertEquals(exitCodeOf(fail('task_shard_failed', 'operation_cancelled')), 130);
  assertEquals(exitCodeOf(fail('task_shards_invalid')), 2);
});

// ── Open points of the manifest ───────────────────────────────────────────

const manifestWith = (tasks: Record<string, unknown>) => {
  const parsed = ManifestSchema.parse({
    schemaVersion: 1,
    project: { id: 'shop' },
    compose: { files: ['compose.yaml'] },
    defaults: { services: ['app'] },
    tasks,
  });

  return validateReferences(parsed);
};

Deno.test('an interactive shard setup or teardown is refused', () => {
  for (const role of ['shardSetup', 'shardTeardown']) {
    assertEquals(
      manifestWith({
        console: { service: 'app', argv: ['sh'], interactive: true },
        test: { service: 'app', argv: ['t'], parallel: { [role]: 'console' } },
      }),
      ['task_parallel_invalid'],
      role,
    );
  }
});

Deno.test('parallel on an exec-mode task is refused: shards are containers of their own', () => {
  assertEquals(
    manifestWith({ test: { service: 'app', argv: ['t'], mode: 'exec', parallel: {} } }),
    ['task_parallel_invalid'],
  );

  // A setup may exec in a running service, such as one that creates the shard's database.
  assertEquals(
    manifestWith({
      'db:create': { service: 'db', argv: ['createdb'], mode: 'exec' },
      test: { service: 'app', argv: ['t'], parallel: { shardSetup: 'db:create' } },
    }),
    [],
  );
});

Deno.test(
  'ace plan task shows the shard setup and teardown, in plain text and --json',
  async () => {
    const { project } = await createProject('shards-plan', [
      'tasks:',
      '  db: { service: web, argv: [db] }',
      '  setup: { service: web, argv: [setup], dependsOn: [db] }',
      '  teardown: { service: store, argv: [teardown] }',
      '  test: { service: web, argv: [test], parallel: { shards: 2, shardSetup: setup, shardTeardown: teardown } }',
    ]);

    const json = await runAce({
      args: ['plan', 'task', 'test', '--json'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(json.code, 0, json.stdout);

    const data = envelope(json.stdout).result.data as {
      tasks: { id: string }[];
      shardSetup: { id: string; argv: string[]; service: string } | null;
      shardTeardown: { id: string; argv: string[]; service: string } | null;
    };

    // The setup's own dependencies run once, before any shard.
    assertEquals(
      data.tasks.map(({ id }) => id),
      ['db', 'test'],
    );

    assertEquals(
      [data.shardSetup?.id, data.shardSetup?.argv, data.shardTeardown?.service],
      ['setup', ['setup'], 'store'],
    );

    const text = await runAce({
      args: ['plan', 'task', 'test'],
      cwd: project,
      runner: fakeStack().runner,
    });

    assertEquals(
      text.stdout,
      [
        'db: run in web: db',
        'test: run in web: test',
        '  parallel: shards 2, 1 cpu each, setup setup, teardown teardown',
        '  shard setup: run in web: setup',
        '  shard teardown: run in store: teardown',
        '',
      ].join('\n'),
    );
  },
);

// ── Machine slots for tasks that run once ─────────────────────────────────

const heavyTasks = [
  'tasks:',
  '  lint: { service: web, argv: [lint] }',
  '  e2e: { service: web, argv: [e2e], cpus: 2, timeoutSeconds: 1 }',
];

type RunData = { slotWaits?: { task: string; waitedMs: number }[] };

// Holds the whole pool of the fake engine's eight cpus (six) as another project's run.
async function holdWholePool(pool: string) {
  const other = await resultOf(() =>
    Acquire.execute({
      dir: pool,
      cpus: 6,
      capacity: { cpus: 64 },
      owner: { stack: 'other-project', task: 'build' },
    }),
  );

  assert(other.success);

  return other.data;
}

Deno.test(
  'ace run: a task with cpus waits for a machine slot, says who holds it, and its timeout starts after',
  async () => {
    await withShardFolders(async ({ pool }) => {
      const { project } = await createProject('heavy-wait', heavyTasks);
      const other = await holdWholePool(pool);
      const stack = shardStack();
      let stderr = '';

      // The other run lets go after longer than the task's own timeout of one second.
      const released = new Promise<void>((resolve) => {
        setTimeout(() => other.release().then(resolve), 1500);
      });

      const code = await within(
        20000,
        runCli({
          args: ['run', 'e2e'],
          cwd: project,
          environment: {},
          stdout: () => {},
          stderr: (text) => {
            stderr += text;
          },
          runner: stack.runner,
          probe: () => Promise.resolve(true),
          holdsTerminal: () => Promise.resolve(false),
        }),
      );

      await waitFor('the run to be released', released);

      assertEquals(code, 0, stderr);
      assertStringIncludes(
        stderr,
        '[e2e] waiting for a machine slot: 6 of 6 CPUs held by other-project/build\n',
      );

      assertMatch(stderr, /^\[e2e\] got a machine slot after [12]s$/m);
      assertEquals(
        stack.calls.map(({ command, timeoutMs }) => [command[0], timeoutMs]),
        [['e2e', 1000]],
      );

      // Released after the run: nothing is left holding.
      assertEquals(await readHeld(pool), { cpus: 0, memoryBytes: 0 });
    });
  },
);

Deno.test('ace run --json: the result says how long each step with cpus waited', async () => {
  await withShardFolders(async ({ pool }) => {
    const { project } = await createProject('heavy-wait-json', heavyTasks);
    const other = await holdWholePool(pool);

    const released = new Promise<void>((resolve) => {
      setTimeout(() => other.release().then(resolve), 600);
    });

    const { code, stdout } = await within(
      20000,
      runAce({ args: ['run', 'e2e', '--json'], cwd: project, runner: shardStack().runner }),
    );

    await waitFor('the run to be released', released);
    assertEquals(code, 0, stdout);

    const data = envelope(stdout).result.data as {
      slotWaits: { task: string; waitedMs: number }[];
    };

    assertEquals(
      data.slotWaits.map(({ task }) => task),
      ['e2e'],
    );

    assert(data.slotWaits[0].waitedMs >= 500, `waited ${data.slotWaits[0].waitedMs} ms`);
  });
});

Deno.test(
  'ace run: --no-wait starts at once over a full pool, and a task without cpus never waits',
  async () => {
    await withShardFolders(async ({ pool }) => {
      const { project } = await createProject('heavy-no-wait', heavyTasks);
      const other = await holdWholePool(pool);

      try {
        const stack = shardStack();

        const skipped = await within(
          5000,
          runAce({
            args: ['run', 'e2e', '--no-wait', '--json'],
            cwd: project,
            runner: stack.runner,
          }),
        );

        assertEquals(skipped.code, 0, skipped.stdout);
        assertEquals((envelope(skipped.stdout).result.data as RunData).slotWaits, [
          { task: 'e2e', waitedMs: 0 },
        ]);

        const light = await within(
          5000,
          runAce({ args: ['run', 'lint', '--json'], cwd: project, runner: stack.runner }),
        );

        assertEquals(light.code, 0, light.stdout);
        assertEquals((envelope(light.stdout).result.data as RunData).slotWaits, undefined);
        assertEquals(
          stack.calls.map(({ command }) => command[0]),
          ['e2e', 'lint'],
        );

        // The other run's slots are still the only ones held.
        assertEquals(await readHeld(pool), { cpus: 6, memoryBytes: 0 });
      } finally {
        await other.release();
      }
    });
  },
);

Deno.test('ace run: a task with more cpus than the pool is refused before it waits', async () => {
  await withShardFolders(async () => {
    const { project } = await createProject('heavy-too-big', [
      'tasks:',
      '  e2e: { service: web, argv: [e2e], cpus: 7 }',
    ]);

    const stack = shardStack();

    const { code, stdout } = await within(
      5000,
      runAce({ args: ['run', 'e2e', '--json'], cwd: project, runner: stack.runner }),
    );

    assertEquals(code, exitCodeOf(fail('slot_request_exceeds_capacity')), stdout);
    assertEquals(envelope(stdout).result.errors, [{ id: 'slot_request_exceeds_capacity' }]);
    assertEquals(stack.calls, []);
  });
});

Deno.test('ace slots: lists who holds the machine slots, as a table and as JSON', async () => {
  await withShardFolders(async ({ pool }) => {
    const other = await holdWholePool(pool);

    try {
      const human = await within(
        5000,
        runAce({ args: ['slots'], cwd: testRoot, runner: shardStack().runner }),
      );

      assertEquals(human.code, 0, human.stdout + human.stderr);
      assertMatch(
        human.stdout,
        new RegExp(
          `^Machine slots: 6 of 6 CPUs held\\n {2}other-project/build {2}6 CPUs {2}pid ${Deno.pid}\\n$`,
        ),
      );

      const json = await within(
        5000,
        runAce({ args: ['slots', '--json'], cwd: testRoot, runner: shardStack().runner }),
      );

      assertEquals(envelope(json.stdout).result.data, {
        capacity: { cpus: 6, memoryBytes: 16 * 1024 ** 3 },
        held: { cpus: 6, memoryBytes: 0 },
        holders: [
          {
            cpus: 6,
            memoryBytes: 0,
            owner: { stack: 'other-project', task: 'build' },
            pid: Deno.pid,
          },
        ],
      });
    } finally {
      await other.release();
    }

    const empty = await within(
      5000,
      runAce({ args: ['slots'], cwd: testRoot, runner: shardStack().runner }),
    );

    assertEquals(empty.stdout, 'Machine slots: 0 of 6 CPUs held\n  Nothing holds a slot.\n');
  });
});

Deno.test('task cpus and memory: refused beside parallel, and memory needs cpus', () => {
  assertEquals(manifestWith({ e2e: { service: 'app', argv: ['e'], cpus: 4, memory: '2g' } }), []);
  assertEquals(manifestWith({ test: { service: 'app', argv: ['t'], cpus: 2, parallel: {} } }), [
    'task_cost_invalid',
  ]);

  assertEquals(manifestWith({ e2e: { service: 'app', argv: ['e'], memory: '2g' } }), [
    'task_cost_invalid',
  ]);
});

Deno.test('--no-wait goes only with run <task>, and ace slots takes no workspace', async () => {
  const noWait = await runAce({
    args: ['status', '--no-wait'],
    cwd: testRoot,
    runner: shardStack().runner,
  });

  assertEquals(noWait.code, exitCodeOf(fail('arguments_invalid')), noWait.stdout);
  assertStringIncludes(noWait.stdout, '--no-wait only goes with run <task>.');

  const slots = await runAce({
    args: ['slots', '-w', 'review'],
    cwd: testRoot,
    runner: shardStack().runner,
  });

  assertEquals(slots.code, exitCodeOf(fail('arguments_invalid')), slots.stdout);
  assertStringIncludes(slots.stdout, 'slots takes no -w');

  const extra = await runAce({
    args: ['slots', 'all'],
    cwd: testRoot,
    runner: shardStack().runner,
  });

  assertStringIncludes(extra.stdout, 'Unexpected argument all.');
});

Deno.test(
  'ace run: ordinary tasks get CPU and memory limits, rounded job counts and cleanup',
  async () => {
    await withShardFolders(async ({ temp }) => {
      for (const [cpus, jobs] of [
        [2.9, '2'],
        [0.5, '1'],
      ] as const) {
        const { project } = await createProject('ordinary-limits', [
          'tasks:',
          `  test: { service: web, argv: [test], cpus: ${cpus}${cpus < 1 ? '' : ', memory: 64m'} }`,
        ]);

        const stack = shardStack({ respond: () => ({ exitCode: cpus < 1 ? 7 : 0 }) });

        const { code, stdout } = await runAce({
          args: ['run', 'test', '--json'],
          cwd: project,
          runner: stack.runner,
        });

        assertEquals(code, cpus < 1 ? 5 : 0, stdout);
        assertEquals(stack.calls.length, 1);
        assertEquals(stack.calls[0].environment.ACE_TASK_CPUS, jobs);

        assertEquals(stack.calls[0].limits, {
          services: {
            web: {
              cpus,
              ...(cpus < 1 ? {} : { mem_limit: 67108864 }),
              deploy: {
                resources: {
                  limits: { cpus: String(cpus), ...(cpus < 1 ? {} : { memory: '67108864' }) },
                },
              },
            },
          },
        });

        assertEquals([...Deno.readDirSync(temp)], []);
      }
    });
  },
);

Deno.test('ace run: no declared CPUs leaves the run unlimited and adds no job count', async () => {
  await withShardFolders(async ({ temp }) => {
    const { project } = await createProject('ordinary-unlimited', [
      'tasks:',
      '  test: { service: web, argv: [test] }',
    ]);

    const stack = shardStack();

    const { code, stdout } = await runAce({
      args: ['run', 'test', '--json'],
      cwd: project,
      runner: stack.runner,
    });

    assertEquals(code, 0, stdout);
    assertEquals(stack.calls[0].limits, null);
    assertEquals(stack.calls[0].environment.ACE_TASK_CPUS, undefined);
    assertEquals([...Deno.readDirSync(temp)], []);
  });
});

Deno.test(
  'ace run: exec CPU declarations remain bookkeeping and export the job count',
  async () => {
    await withShardFolders(async ({ temp }) => {
      const { project } = await createProject('exec-cpu-budget', [
        'tasks:',
        '  test: { service: web, mode: exec, argv: [test], cpus: 2.9, memory: 64m }',
      ]);

      const stack = shardStack();
      const name = await fixtureProjectName('exec-cpu-budget');
      stack.fake.containers.set('exec-target', {
        name: 'exec-target',
        project: name,
        service: 'web',
        status: 'running',
        hostPorts: {},
      });

      const requests: ProcessRequest[] = [];

      const runner: ProcessRunner = {
        run(request) {
          requests.push(request);

          return stack.runner.run(request);
        },
      };

      const { code, stdout } = await runAce({
        args: ['run', 'test', '--json'],
        cwd: project,
        runner,
      });

      assertEquals(code, 0, stdout);
      const exec = requests.find((request) => composeTail(request.argv)[0] === 'exec');
      assert(exec);
      assert(exec.argv.includes('ACE_TASK_CPUS=2'));
      assertEquals(exec.argv.filter((argument) => argument === '-f').length, 1);
      assertEquals(stack.calls.length, 0);
      assertEquals([...Deno.readDirSync(temp)], []);
    });
  },
);

Deno.test('ace run: parallel job counts round down separately in every shard', async () => {
  await withShardFolders(async () => {
    for (const [cpus, jobs] of [
      [0.5, '1'],
      [2.9, '2'],
    ] as const) {
      const { project } = await createProject(
        'shard-job-counts',
        shardTasks(`{ shards: 2, cpus: ${cpus} }`),
      );

      const stack = shardStack();

      const { code, stdout } = await runAce({
        args: ['run', 'test', '--json'],
        cwd: project,
        runner: stack.runner,
      });

      assertEquals(code, 0, stdout);
      assertEquals(stack.calls.length, 2);

      for (const call of stack.calls) {
        assertEquals(call.environment.ACE_TASK_CPUS, jobs);
        assertEquals(call.limits, {
          services: { web: { cpus, deploy: { resources: { limits: { cpus: String(cpus) } } } } },
        });
      }
    }
  });
});
