import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { fail, succeed } from '@/core/operation.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import type { ProcessOutcome, ProcessRequest, ProcessRunner } from '@/infrastructure/process.ts';
import { createState } from '@/infrastructure/state.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';
import { loadProject } from '@/projects/load.ts';
import { createSetup } from '@/projects/operations/setup.ts';

const testRoot = '/private/tmp/ace-tests';

const composeDiagnostic =
  'validating compose.yaml: services.web.healthcheck.interval: invalid duration "bogus"\n';

function outcome(overrides: Partial<ProcessOutcome> = {}): ProcessOutcome {
  return {
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    stdout: '',
    stderr: '',
    truncated: false,
    ...overrides,
  };
}

const interrupted: Record<string, Partial<ProcessOutcome>> = {
  operation_cancelled: { exitCode: null, cancelled: true },
  operation_timeout: { exitCode: null, signal: 'SIGTERM', timedOut: true },
};

async function writeProject(root: string, repositories: string[] = []): Promise<string> {
  const project = join(root, 'project');

  await Deno.mkdir(project);
  await Deno.writeTextFile(join(project, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
  await Deno.writeTextFile(
    join(project, 'ace.yaml'),
    [
      'schemaVersion: 1',
      'project: { id: docker-setup-repairs }',
      'compose: { files: [compose.yaml] }',
      'defaults: { services: [web] }',
      ...(repositories.length ? ['repositories:', ...repositories] : []),
    ].join('\n'),
  );

  return project;
}

function createHarness({
  root,
  project,
  respond,
}: {
  root: string;
  project: string;
  respond: (request: ProcessRequest) => ProcessOutcome;
}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    async run(request) {
      requests.push(request);

      return succeed(respond(request));
    },
  };

  const options = {
    cwd: project,
    environment: {},
    stateDirectory: join(root, 'state'),
    runner,
    stdout: (output: string) => {
      stdout.push(output);
    },
    stderr: (output: string) => {
      stderr.push(output);
    },
  };

  return { options, stdout, stderr, requests };
}

async function register(harness: ReturnType<typeof createHarness>): Promise<string> {
  const exit = await runCli({
    ...harness.options,
    args: ['project', 'register', 'ace.yaml', '--json'],
  });

  assertEquals(exit, 0, harness.stdout.at(-1));

  return JSON.parse(harness.stdout.pop()!).result.data.installationId;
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

const environmentRepository = [
  '  app:',
  '    path: .',
  '    environmentFiles:',
  '      - { source: first.example, destination: first.env }',
  '      - { source: second.example, destination: second.env }',
];

Deno.test('setup cancelled after its plan copies no environment files', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const project = await writeProject(root, environmentRepository);
    await Deno.writeTextFile(join(project, 'first.example'), 'FIRST=example\n');
    await Deno.writeTextFile(join(project, 'second.example'), 'SECOND=example\n');

    const harness = createHarness({ root, project, respond: () => outcome() });
    const installationId = await register(harness);
    const controller = new AbortController();

    const exit = await runCli({
      ...harness.options,
      args: ['setup', '--project', installationId, '--json'],
      signal: controller.signal,
      stderr: (output: string) => {
        if (JSON.parse(output).event === 'planned') {
          controller.abort();
        }
      },
    });

    const envelope = JSON.parse(harness.stdout.pop()!);

    assertEquals(exit, 130);
    assertEquals(envelope.result, { success: false, errors: ['operation_cancelled'] });
    assertEquals(envelope.report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(await pathMissing(join(project, 'first.env')), true);
    assertEquals(await pathMissing(join(project, 'second.env')), true);
    assertEquals(harness.requests, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('setup cancelled between copies keeps the completed copy inventory', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const project = await writeProject(root, environmentRepository);
    await Deno.writeTextFile(join(project, 'first.example'), 'FIRST=example\n');
    await Deno.writeTextFile(join(project, 'second.example'), 'SECOND=example\n');

    const loaded = await loadProject(join(project, 'ace.yaml'));
    assert(loaded.success);

    const controller = new AbortController();
    const state = createState(join(root, 'state'));
    const journal: string[] = [];
    const report: Record<string, unknown> = {};

    const result = await createSetup({
      state: {
        ...state,
        journal: async (operationId, step, target, stepOutcome, errors) => {
          journal.push(`${step} ${target.slice(project.length + 1)} ${stepOutcome}`);
          await state.journal(operationId, step, target, stepOutcome, errors);

          if (step === 'copy_file' && stepOutcome === 'completed') {
            controller.abort();
          }
        },
      },
      trace: {
        invocationId: crypto.randomUUID(),
        projectId: 'docker-setup-repairs',
        workspaceId: null,
        report,
        emit: () => {},
      },
      runner: {
        run: async () => fail('process_unavailable'),
      },
      signal: controller.signal,
    }).execute({ project: loaded.data, offline: true });

    assertEquals(result, fail('operation_cancelled'));
    assertEquals(journal, ['copy_file first.env intent', 'copy_file first.env completed']);
    assertEquals(report.setup, { cloned: [], environmentFiles: [join(project, 'first.env')] });
    assertEquals(await Deno.readTextFile(join(project, 'first.env')), 'FIRST=example\n');
    assertEquals(await pathMissing(join(project, 'second.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function setupFixture(root: string, first = 'FIRST=example\n') {
  const project = await writeProject(root, environmentRepository);
  await Deno.writeTextFile(join(project, 'first.example'), first);
  await Deno.writeTextFile(join(project, 'second.example'), 'SECOND=example\n');

  const loaded = await loadProject(join(project, 'ace.yaml'));
  assert(loaded.success);

  return { project, loaded: loaded.data, state: createState(join(root, 'state')) };
}

function runSetup({
  project,
  loaded,
  state,
  signal,
  onJournal = () => {},
}: Awaited<ReturnType<typeof setupFixture>> & {
  signal: AbortSignal;
  onJournal?: (entry: string) => void;
}) {
  const journal: string[] = [];
  const report: Record<string, unknown> = {};

  const result = createSetup({
    state: {
      ...state,
      journal: async (operationId, step, target, stepOutcome, errors) => {
        const entry = `${step} ${target.slice(project.length + 1)} ${stepOutcome}`;
        journal.push(errors?.length ? `${entry} ${errors.join(',')}` : entry);
        await state.journal(operationId, step, target, stepOutcome, errors);
        onJournal(entry);
      },
    },
    trace: {
      invocationId: crypto.randomUUID(),
      projectId: 'docker-setup-repairs',
      workspaceId: null,
      report,
      emit: () => {},
    },
    runner: {
      run: async () => fail('process_unavailable'),
    },
    signal,
  }).execute({ project: loaded, offline: true });

  return { result, journal, report };
}

Deno.test('setup cancelled after a copy intent writes no environment file', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const fixture = await setupFixture(root);
    const controller = new AbortController();

    const { result, journal, report } = runSetup({
      ...fixture,
      signal: controller.signal,
      onJournal: (entry) => {
        if (entry === 'copy_file first.env intent') {
          controller.abort();
        }
      },
    });

    assertEquals(await result, fail('operation_cancelled'));
    assertEquals(journal, ['copy_file first.env intent']);
    assertEquals(report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(await pathMissing(join(fixture.project, 'first.env')), true);
    assertEquals(await pathMissing(join(fixture.project, 'second.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test('setup cancelled mid-copy removes the partial environment file', async () => {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const fixture = await setupFixture(root, 'A'.repeat(200_000));
    const destination = join(fixture.project, 'first.env');
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;
    const partialSizes: number[] = [];

    // Cancellation lands once the first 64 KiB chunk is on disk and more remain to be written.
    Object.defineProperty(signal, 'aborted', {
      get: () => {
        try {
          const { size } = Deno.statSync(destination);

          // abort() reads `aborted` itself, so the size is recorded first to stop re-entry.
          if (size > 0 && !partialSizes.length) {
            partialSizes.push(size);
            controller.abort();
          }
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) {
            throw error;
          }
        }

        return aborted.call(signal);
      },
    });

    const { result, journal, report } = runSetup({ ...fixture, signal });

    assertEquals(await result, fail('operation_cancelled'));
    assertEquals(partialSizes, [65536]);
    assertEquals(journal, [
      'copy_file first.env intent',
      'copy_file first.env failed operation_cancelled',
    ]);

    assertEquals(report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(await pathMissing(destination), true);
    assertEquals(await pathMissing(join(fixture.project, 'second.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'setup cancelled after its final copy reports cancellation and keeps the copy',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const fixture = await setupFixture(root);
      const controller = new AbortController();

      const { result, journal, report } = runSetup({
        ...fixture,
        signal: controller.signal,
        onJournal: (entry) => {
          if (entry === 'copy_file second.env completed') {
            controller.abort();
          }
        },
      });

      assertEquals(await result, fail('operation_cancelled'));
      assertEquals(journal, [
        'copy_file first.env intent',
        'copy_file first.env completed',
        'copy_file second.env intent',
        'copy_file second.env completed',
      ]);

      assertEquals(report.setup, {
        cloned: [],
        environmentFiles: [join(fixture.project, 'first.env'), join(fixture.project, 'second.env')],
      });

      assertEquals(await Deno.readTextFile(join(fixture.project, 'first.env')), 'FIRST=example\n');
      assertEquals(
        await Deno.readTextFile(join(fixture.project, 'second.env')),
        'SECOND=example\n',
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'compose cancellation and timeout keep their operation identifiers and exits',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const project = await writeProject(root);

      for (const [identifier, flags] of Object.entries(interrupted)) {
        const harness = createHarness({ root, project, respond: () => outcome(flags) });
        const installationId = await register(harness);

        const exit = await runCli({
          ...harness.options,
          args: ['plan', 'up', '--project', installationId, '--json'],
        });

        const envelope = JSON.parse(harness.stdout.pop()!);

        assertEquals(
          harness.requests.map((request) => request.argv.at(-3)),
          ['config'],
        );

        assertEquals(envelope.result, { success: false, errors: [identifier] });
        assertEquals(exit, identifier === 'operation_cancelled' ? 130 : 124);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'workspace create maps interrupted Docker host inspection to exits 130 and 124',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const project = await writeProject(root);

      for (const [identifier, flags] of Object.entries(interrupted)) {
        const harness = createHarness({ root, project, respond: () => outcome(flags) });
        const installationId = await register(harness);

        const exit = await runCli({
          ...harness.options,
          args: [
            'workspace',
            'create',
            identifier.replace('operation_', ''),
            '--project',
            installationId,
            '--root',
            join(root, identifier),
            '--json',
          ],
        });

        const envelope = JSON.parse(harness.stdout.pop()!);

        assertEquals(harness.requests.length, 1);
        assertEquals(harness.requests[0].executable, 'docker');
        assertEquals(envelope.result, { success: false, errors: [identifier] });
        assertEquals(exit, identifier === 'operation_cancelled' ? 130 : 124);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test('host inspection preserves interruption at every Docker step', async () => {
  const steps = ['context', 'info', 'ps', 'container'];

  for (const step of steps) {
    for (const [identifier, flags] of Object.entries(interrupted)) {
      const commands: string[] = [];

      const runner: ProcessRunner = {
        async run({ argv }) {
          commands.push(argv[0]);

          if (argv[0] === step) {
            return succeed(outcome(flags));
          }

          const responses: Record<string, string> = {
            context: JSON.stringify([{ Endpoints: { docker: { Host: 'unix:///fixture.sock' } } }]),
            info: 'daemon-fixture\n',
            ps: 'abcdef123456\n',
          };

          return succeed(outcome({ stdout: responses[argv[0]] ?? '' }));
        },
      };

      const docker = createDocker({ runner, signal: new AbortController().signal });
      const result = await createHostInspector(docker, {})();

      assertEquals(result, fail(identifier), `${step} ${identifier}`);
      assertEquals(commands.at(-1), step);
    }
  }
});

Deno.test(
  'compose failure reports the child exit and a transient quiet-aware diagnostic',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const project = await writeProject(root);

      const harness = createHarness({
        root,
        project,
        respond: () => outcome({ exitCode: 17, stderr: composeDiagnostic }),
      });

      const installationId = await register(harness);

      const exit = await runCli({
        ...harness.options,
        args: ['plan', 'up', '--project', installationId, '--json'],
      });

      const output = harness.stdout.pop()!;
      const envelope = JSON.parse(output);

      assertEquals(exit, 4);
      assertEquals(envelope.result, { success: false, errors: ['compose_failed'] });
      assertEquals(envelope.report.childExitCode, 17);
      assertEquals(output.includes('bogus'), false);
      assertEquals(harness.stderr.filter((entry) => entry === composeDiagnostic).length, 1);

      const journals = join(root, 'state', 'journals');

      for (const entry of (await pathMissing(journals)) ? [] : Deno.readDirSync(journals)) {
        assertEquals(
          (await Deno.readTextFile(join(journals, entry.name))).includes('bogus'),
          false,
        );
      }

      harness.stderr.length = 0;

      const quietExit = await runCli({
        ...harness.options,
        args: ['plan', 'up', '--project', installationId, '--json', '--quiet'],
      });

      const quiet = JSON.parse(harness.stdout.pop()!);

      assertEquals(quietExit, 4);
      assertEquals(quiet.report.childExitCode, 17);
      assertEquals(harness.stderr, []);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
