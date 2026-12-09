import { assert, assertEquals } from '@std/assert';
import { parse } from '@std/yaml';
import { basename } from '@std/path';
import { succeed } from '@/core/operation.ts';
import { renderHuman } from '@/cli/human.ts';
import { createCompose } from '@/stacks/compose.ts';
import { createDocker, engineCapacity } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { ManifestSchema, parseMemorySize } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/lib/validation.ts';
import { planTask } from '@/tasks/lib/plan.ts';
import { writeTempFile } from '@/infrastructure/tempFiles.ts';
import {
  shardLimitArguments,
  shardLimitFile,
  shardLimitOverride,
} from '@/tasks/lib/shardLimitOverride.ts';
import { ComposeSchema } from '@/infrastructure/composeModel.ts';
import { fakeStack, outcome } from './helpers/fakeDocker.ts';
import { resultOf } from './helpers/result.ts';
import { createProject, envelope, runAce, testRoot } from './helpers/derivedProject.ts';

const base = {
  schemaVersion: 1,
  project: { id: 'shop' },
  compose: { files: ['compose.yaml'] },
  defaults: { services: ['web'] },
};

const withTasks = (tasks: Record<string, unknown>) => ManifestSchema.safeParse({ ...base, tasks });

const parallelOf = (parallel: unknown) => {
  const parsed = withTasks({ test: { service: 'app', argv: ['test'], parallel } });

  return parsed.success ? parsed.data.tasks.test.parallel : null;
};

function recordingRunner(respond: (request: ProcessRequest) => ProcessOutcome): {
  runner: ProcessRunner;
  requests: ProcessRequest[];
} {
  const requests: ProcessRequest[] = [];

  return {
    requests,
    runner: {
      run(request) {
        requests.push(request);

        return Promise.resolve(respond(request));
      },
    },
  };
}

// ── Schema ────────────────────────────────────────────────────────────────

Deno.test('a parallel block takes its defaults and a task without one has none', () => {
  assertEquals(parallelOf({}), {
    shards: 'auto',
    max: 4,
    cpus: 1,
    memoryBytes: null,
  });

  const parsed = withTasks({ test: { service: 'app', argv: ['test'] } });

  assert(parsed.success);
  assertEquals(parsed.data.tasks.test.parallel, undefined);
});

Deno.test('a parallel block keeps what it declares, with memory in bytes', () => {
  assertEquals(
    parallelOf({
      shards: 'auto',
      max: 6,
      cpus: 0.5,
      memory: '1g',
      shardSetup: 'test:db',
      shardTeardown: 'test:db-drop',
    }),
    {
      shards: 'auto',
      max: 6,
      cpus: 0.5,
      memory: '1g',
      memoryBytes: 1073741824,
      shardSetup: 'test:db',
      shardTeardown: 'test:db-drop',
    },
  );

  assertEquals(parallelOf({ shards: 1 })?.shards, 1);
  assertEquals(parallelOf({ shards: 64, max: 64 })?.shards, 64);
});

Deno.test('a parallel block outside its ranges is refused', () => {
  const refused = [
    { shards: 0 },
    { shards: 65 },
    { shards: 2.5 },
    { shards: 'all' },
    { shards: '4' },
    { max: 0 },
    { max: 65 },
    { max: 1.5 },
    { cpus: 0 },
    { cpus: -1 },
    { cpus: '1' },
    { memory: '1t' },
    { memory: 'g' },
    { memory: '-1g' },
    { memory: '0' },
    { memory: 1024 },
    { shards: 2, extra: true },
  ];

  for (const parallel of refused) {
    const parsed = withTasks({ test: { service: 'app', argv: ['test'], parallel } });

    assertEquals(parsed.success, false, JSON.stringify(parallel));
  }
});

Deno.test('a memory size is read the way Docker reads it', () => {
  const sizes: [string, number | null][] = [
    ['512', 512],
    ['512b', 512],
    ['1k', 1024],
    ['1KB', 1024],
    ['64m', 67108864],
    ['64Mb', 67108864],
    ['1g', 1073741824],
    ['1.5G', 1610612736],
    ['0.5m', 524288],
    ['0', null],
    ['0.1b', null],
    ['1bb', null],
    ['1t', null],
    ['', null],
    [' 1g', null],
    ['1 g', null],
    ['m', null],
  ];

  for (const [text, bytes] of sizes) {
    assertEquals(parseMemorySize(text), bytes, text);
  }
});

// ── Validation ────────────────────────────────────────────────────────────

const valid = (tasks: Record<string, unknown>) => {
  const parsed = withTasks(tasks);

  assert(parsed.success, JSON.stringify(tasks));

  return validateReferences(parsed.data);
};

Deno.test('shard setup and teardown must name declared tasks, like dependsOn', () => {
  const db = { service: 'app', argv: ['db'] };

  assertEquals(
    valid({ db, test: { service: 'app', argv: ['t'], parallel: { shardSetup: 'ghost' } } }),
    ['task_unknown'],
  );

  assertEquals(
    valid({ db, test: { service: 'app', argv: ['t'], parallel: { shardTeardown: 'ghost' } } }),
    ['task_unknown'],
  );

  assertEquals(
    valid({
      db,
      test: { service: 'app', argv: ['t'], parallel: { shardSetup: 'db', shardTeardown: 'db' } },
    }),
    [],
  );
});

Deno.test('an interactive task cannot run in shards', () => {
  assertEquals(
    valid({ shell: { service: 'app', argv: ['sh'], interactive: true, parallel: {} } }),
    ['task_parallel_invalid'],
  );

  assertEquals(valid({ shell: { service: 'app', argv: ['sh'], interactive: true } }), []);
});

Deno.test('a cycle through dependsOn, shard setup or shard teardown is refused', () => {
  assertEquals(
    valid({
      db: { service: 'app', argv: ['db'], dependsOn: ['test'] },
      test: { service: 'app', argv: ['t'], parallel: { shardSetup: 'db' } },
    }),
    ['dependency_cycle'],
  );

  assertEquals(
    valid({
      drop: { service: 'app', argv: ['drop'], dependsOn: ['test'] },
      test: { service: 'app', argv: ['t'], parallel: { shardTeardown: 'drop' } },
    }),
    ['dependency_cycle'],
  );

  assertEquals(valid({ test: { service: 'app', argv: ['t'], parallel: { shardSetup: 'test' } } }), [
    'dependency_cycle',
  ]);
});

// ── Plan and doctor ───────────────────────────────────────────────────────

const parallelManifest = () =>
  ManifestSchema.parse({
    ...base,
    tasks: {
      'test:db': { service: 'app', argv: ['db'] },
      'test:db-drop': { service: 'app', argv: ['drop'] },
      test: {
        service: 'app',
        script: 'scripts/test.sh',
        parallel: {
          max: 6,
          cpus: 0.5,
          memory: '1g',
          shardSetup: 'test:db',
          shardTeardown: 'test:db-drop',
        },
      },
    },
  });

const shown = {
  shards: 'auto' as const,
  max: 6,
  cpus: 0.5,
  memory: '1g',
  memoryBytes: 1073741824,
  shardSetup: 'test:db',
  shardTeardown: 'test:db-drop',
};

Deno.test('the task plan carries the parallel block, and null for a task without one', async () => {
  const model = ComposeSchema.parse({ services: { web: {}, app: {} } });
  const planned = await resultOf(() => planTask(parallelManifest(), model, 'test', []));

  assert(planned.success);
  assertEquals(planned.data.tasks[0].parallel, shown);

  const plain = await resultOf(() => planTask(parallelManifest(), model, 'test:db', []));

  assert(plain.success);
  assertEquals(plain.data.tasks[0].parallel, null);
});

const human = (operation: string, data: unknown) =>
  renderHuman({
    schemaVersion: 2,
    invocationId: 'i',
    projectId: 'shop',
    workspace: 'default',
    operation,
    result: succeed(data),
    report: {},
  });

Deno.test('plain-text plan shows how a task runs in shards', () => {
  const task = { id: 'test', service: 'app', mode: 'run', interactive: false, prerequisites: [] };

  assertEquals(
    human('Tasks.Plan', {
      tasks: [
        { ...task, id: 'lint', argv: ['lint'], parallel: null },
        { ...task, argv: ['scripts/test.sh'], parallel: shown },
      ],
      builds: [],
      repositories: [],
      startupRoots: ['web'],
    }),
    [
      'lint: run in app: lint',
      'test: run in app: scripts/test.sh',
      '  parallel: shards auto (max 6), 0.5 cpus and 1g memory each, ' +
        'setup test:db, teardown test:db-drop',
      '',
    ].join('\n'),
  );

  assertEquals(
    human('Tasks.Plan', {
      tasks: [
        {
          ...task,
          argv: ['t'],
          parallel: { shards: 3, max: 4, cpus: 1, memoryBytes: null },
        },
      ],
      builds: [],
      repositories: [],
      startupRoots: ['web'],
    }),
    'test: run in app: t\n  parallel: shards 3, 1 cpu each\n',
  );
});

Deno.test('ace plan task --json carries the parallel block', async () => {
  const { project } = await createProject('parallel-plan', [
    'tasks:',
    '  test:db: { service: web, argv: [db] }',
    '  test: { service: web, argv: [t], parallel: { max: 6, memory: 512m, shardSetup: test:db } }',
  ]);

  const { code, stdout } = await runAce({
    args: ['plan', 'task', 'test', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(code, 0, stdout);

  const data = envelope(stdout).result.data as { tasks: { id: string; parallel: unknown }[] };

  assertEquals(
    data.tasks.map(({ id, parallel }) => ({ id, parallel })),
    [
      {
        id: 'test',
        parallel: {
          shards: 'auto',
          max: 6,
          cpus: 1,
          memory: '512m',
          memoryBytes: 536870912,
          shardSetup: 'test:db',
        },
      },
    ],
  );
});

Deno.test('ace doctor lists the tasks that run in shards, in --json and plain text', async () => {
  const { project } = await createProject('parallel-doctor', [
    'tasks:',
    '  test:db: { service: web, argv: [db] }',
    '  test: { service: web, argv: [t], parallel: { shards: 2, cpus: 2, shardSetup: test:db } }',
  ]);

  const json = await runAce({
    args: ['doctor', '--json'],
    cwd: project,
    runner: fakeStack().runner,
  });

  assertEquals(json.code, 0, json.stdout);

  const data = envelope(json.stdout).result.data as { project: { parallelTasks: unknown } };

  assertEquals(data.project.parallelTasks, [
    {
      task: 'test',
      parallel: { shards: 2, max: 4, cpus: 2, memoryBytes: null, shardSetup: 'test:db' },
    },
  ]);

  const text = await runAce({ args: ['doctor'], cwd: project, runner: fakeStack().runner });

  assertEquals(text.code, 0, text.stdout);
  assert(
    text.stdout.includes('Parallel tasks\n  test  shards 2, 2 cpus each, setup test:db\n'),
    text.stdout,
  );
});

// ── Docker engine capacity ────────────────────────────────────────────────

Deno.test('engine capacity reads NCPU and MemTotal from docker info', async () => {
  const { runner, requests } = recordingRunner(() =>
    outcome({ stdout: '{"cpus":16,"memoryBytes":49565007872}\n' }),
  );

  const docker = createDocker({ runner, signal: new AbortController().signal });

  assertEquals(
    await resultOf(() => engineCapacity(docker)),
    succeed({ cpus: 16, memoryBytes: 49565007872 }),
  );

  assertEquals(
    requests.map((request) => [request.executable, ...request.argv]),
    [['docker', 'info', '--format', '{"cpus":{{json .NCPU}},"memoryBytes":{{json .MemTotal}}}']],
  );
});

Deno.test('engine capacity refuses a failed or unreadable docker info', async () => {
  const { signal } = new AbortController();

  const capacity = (respond: () => ProcessOutcome) =>
    resultOf(() =>
      engineCapacity(createDocker({ runner: recordingRunner(respond).runner, signal })),
    );

  const down = await capacity(() =>
    outcome({ exitCode: 1, stderr: 'Cannot connect to the Docker daemon' }),
  );

  assert(!down.success);
  assertEquals(down.errors, [{ id: 'docker_info_failed' }]);

  for (const stdout of ['', 'not json', '{"cpus":0,"memoryBytes":1}', '{"cpus":2}']) {
    const unreadable = await capacity(() => outcome({ stdout }));

    assert(!unreadable.success, stdout);
    assertEquals(unreadable.errors, [{ id: 'docker_output_invalid' }], stdout);
  }
});

// ── Per-shard container limits ────────────────────────────────────────────

Deno.test('the shard override sets both forms of the CPU and memory limits', () => {
  assertEquals(parse(shardLimitOverride({ service: 'app', cpus: 0.5, memoryBytes: 268435456 })), {
    services: {
      app: {
        cpus: 0.5,
        mem_limit: 268435456,
        deploy: { resources: { limits: { cpus: '0.5', memory: '268435456' } } },
      },
    },
  });

  assertEquals(parse(shardLimitOverride({ service: 'app', cpus: 2, memoryBytes: null })), {
    services: { app: { cpus: 2, deploy: { resources: { limits: { cpus: '2' } } } } },
  });
});

Deno.test('a shard run passes its override file to Compose and removes it after', async () => {
  await Deno.mkdir(testRoot, { recursive: true });
  const directory = await Deno.makeTempDir({ dir: testRoot, prefix: 'shard-limits-' });

  try {
    const limits = await writeTempFile({
      directory,
      ...shardLimitFile({ service: 'app', cpus: 1, memoryBytes: 1073741824 }),
    });

    const { runner, requests } = recordingRunner(() => outcome());

    const compose = createCompose({
      runner,
      signal: new AbortController().signal,
    });

    const invocation = {
      prefix: ['compose', '-f', '/p/compose.yaml', '--project-name', 'ace-shop'],
      environment: {},
      directory: '/p',
    };

    await resultOf(() =>
      compose.command({
        invocation: {
          ...invocation,
          prefix: [...invocation.prefix, ...shardLimitArguments(limits.path)],
        },
        argv: ['run', '--rm', 'app'],
      }),
    );

    assertEquals(shardLimitArguments(limits.path), ['-f', limits.path]);
    assert(basename(limits.path).startsWith('shard-limits-'));
    assert(limits.path.endsWith('.yaml'));
    assert(limits.path.startsWith(directory));
    assertEquals(requests[0].argv, [
      'compose',
      '-f',
      '/p/compose.yaml',
      '--project-name',
      'ace-shop',
      '-f',
      limits.path,
      'run',
      '--rm',
      'app',
    ]);

    assertEquals(parse(await Deno.readTextFile(limits.path)), {
      services: {
        app: {
          cpus: 1,
          mem_limit: 1073741824,
          deploy: { resources: { limits: { cpus: '1', memory: '1073741824' } } },
        },
      },
    });

    await limits.remove();
    await limits.remove();

    assertEquals([...Deno.readDirSync(directory)], []);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test('a service name with YAML meaning stays a plain key in the override', () => {
  const text = shardLimitOverride({ service: 'on: yes', cpus: 1, memoryBytes: null });

  assertEquals(Object.keys((parse(text) as { services: object }).services), ['on: yes']);
});
