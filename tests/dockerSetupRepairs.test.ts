import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { runCli } from '@/cli/run.ts';
import { fail, Rejection } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { runWithTrace } from '@/core/trace.ts';
import {} from '@/docker/docker.ts';
import type {
  ProcessOutcome,
  ProcessRequest,
  ProcessRunner,
} from '@/infrastructure/process/request.ts';
import { Setup } from '@/projects/operations/setup.ts';
import { Load } from '@/projects/operations/load.ts';
import { testRoot } from './helpers/testRoot.ts';
import { resultOf } from './helpers/result.ts';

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
  project,
  respond,
}: {
  project: string;
  respond: (request: ProcessRequest) => ProcessOutcome;
}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: ProcessRequest[] = [];

  const runner: ProcessRunner = {
    async run(request) {
      // Deriving the workspace lists its containers first; this project has none yet.
      if (request.argv[0] === 'ps') {
        return outcome();
      }

      requests.push(request);

      return respond(request);
    },
  };

  const options = {
    cwd: project,
    environment: {},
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

    const loaded = await resultOf(() => Load.execute({ manifestFile: join(project, 'ace.yaml') }));
    assert(loaded.success);

    const requests: ProcessRequest[] = [];
    const report: Record<string, unknown> = {};
    const controller = new AbortController();

    const trace = {
      invocationId: crypto.randomUUID(),
      projectId: 'docker-setup-repairs',
      workspaceId: null,
      report,
      emit: (entry: Record<string, unknown>) => {
        if (entry.event === 'planned') {
          controller.abort();
        }
      },
    };

    // The fields of the refusal go to the report, as the command line puts them there.
    const result = await attempt(trace, () =>
      runWithTrace(trace, () =>
        Setup.execute({
          runner: {
            run: async (request) => {
              requests.push(request);

              return outcome();
            },
          },
          signal: controller.signal,
          project: loaded.data,
        }),
      ),
    );

    assertEquals(result, { success: false, errors: [{ id: 'operation_cancelled' }] });
    assertEquals(report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(await pathMissing(join(project, 'first.env')), true);
    assertEquals(await pathMissing(join(project, 'second.env')), true);
    assertEquals(requests, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function setupFixture(root: string, first = 'FIRST=example\n') {
  const project = await writeProject(root, environmentRepository);
  await Deno.writeTextFile(join(project, 'first.example'), first);
  await Deno.writeTextFile(join(project, 'second.example'), 'SECOND=example\n');

  const loaded = await resultOf(() => Load.execute({ manifestFile: join(project, 'ace.yaml') }));
  assert(loaded.success);

  return { project, loaded: loaded.data };
}

function runSetup({
  loaded,
  signal,
}: Awaited<ReturnType<typeof setupFixture>> & { signal: AbortSignal }) {
  const report: Record<string, unknown> = {};

  const trace = {
    invocationId: crypto.randomUUID(),
    projectId: 'docker-setup-repairs',
    workspaceId: null,
    report,
    emit: () => {},
  };

  // The fields of the refusal go to the report, as the command line puts them there.
  const result = attempt(trace, () =>
    runWithTrace(trace, () =>
      Setup.execute({
        runner: {
          run: () => Promise.reject(new Rejection(['process_unavailable'])),
        },
        signal,
        project: loaded,
      }),
    ),
  );

  return { result, report };
}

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

    const { result, report } = runSetup({ ...fixture, signal });

    assertEquals(await result, fail('operation_cancelled'));
    assertEquals(partialSizes, [65536]);
    assertEquals(report.setup, { cloned: [], environmentFiles: [] });
    assertEquals(await pathMissing(destination), true);
    assertEquals(await pathMissing(join(fixture.project, 'second.env')), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  'compose cancellation and timeout keep their operation identifiers and exits',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const project = await writeProject(root);

      for (const [identifier, flags] of Object.entries(interrupted)) {
        const harness = createHarness({ project, respond: () => outcome(flags) });

        const exit = await runCli({
          ...harness.options,
          args: ['plan', 'up', '--json'],
        });

        const envelope = JSON.parse(harness.stdout.pop()!);

        assertEquals(
          harness.requests.map((request) => request.argv.at(-3)),
          ['config'],
        );

        assertEquals(envelope.result, { success: false, errors: [{ id: identifier }] });
        assertEquals(exit, identifier === 'operation_cancelled' ? 130 : 124);
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  'compose failure reports the child exit and a transient quiet-aware diagnostic',
  async () => {
    await Deno.mkdir(testRoot, { recursive: true });

    const root = await Deno.makeTempDir({ dir: testRoot });

    try {
      const project = await writeProject(root);

      const harness = createHarness({
        project,
        respond: () => outcome({ exitCode: 17, stderr: composeDiagnostic }),
      });

      const exit = await runCli({
        ...harness.options,
        args: ['plan', 'up', '--json'],
      });

      const output = harness.stdout.pop()!;
      const envelope = JSON.parse(output);

      assertEquals(exit, 4);
      assertEquals(envelope.result, {
        success: false,
        errors: [{ id: 'compose_failed' }],
        details: {
          stderr: composeDiagnostic,
          exitCode: 17,
          truncated: false,
          tool: 'docker compose',
        },
      });

      assertEquals(envelope.report.childExitCode, 17);
      // The refusal travels in the envelope; it is not also streamed to stderr.
      assertEquals(
        harness.stderr.filter((entry) => entry === composeDiagnostic),
        [],
      );

      harness.stderr.length = 0;

      const quietExit = await runCli({
        ...harness.options,
        args: ['plan', 'up', '--json', '--quiet'],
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

// Cancellation lands as soon as `landed` holds, so the copy in progress decides what is kept.
async function cancelWhen(landed: (project: string) => boolean) {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.makeTempDir({ dir: testRoot });

  try {
    const fixture = await setupFixture(root);
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

    let fired = false;

    Object.defineProperty(signal, 'aborted', {
      get: () => {
        // abort() reads `aborted` itself, so the flag is set first to stop re-entry.
        if (!fired && landed(fixture.project)) {
          fired = true;
          controller.abort();
        }

        return aborted.call(signal);
      },
    });

    const { result, report } = runSetup({ ...fixture, signal });

    return {
      result: await result,
      report,
      first: await Deno.readTextFile(join(fixture.project, 'first.env')).catch(() => null),
      second: await Deno.readTextFile(join(fixture.project, 'second.env')).catch(() => null),
      project: fixture.project,
    };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// A copy has landed once its bytes are on disk; the file exists, empty, a moment earlier.
const copied = (path: string) => {
  try {
    return Deno.statSync(path).size > 0;
  } catch {
    return false;
  }
};

Deno.test('setup cancelled between copies keeps the completed copy inventory', async () => {
  const run = await cancelWhen(
    (project) => copied(join(project, 'first.env')) && !copied(join(project, 'second.env')),
  );

  assertEquals(run.result, fail('operation_cancelled'));
  assertEquals(run.report.setup, {
    cloned: [],
    environmentFiles: [join(run.project, 'first.env')],
  });

  assertEquals(run.first, 'FIRST=example\n');
  assertEquals(run.second, null);
});

Deno.test(
  'setup cancelled after its final copy reports cancellation and keeps both copies',
  async () => {
    const run = await cancelWhen((project) => copied(join(project, 'second.env')));

    assertEquals(run.result, fail('operation_cancelled'));
    assertEquals(run.report.setup, {
      cloned: [],
      environmentFiles: [join(run.project, 'first.env'), join(run.project, 'second.env')],
    });

    assertEquals([run.first, run.second], ['FIRST=example\n', 'SECOND=example\n']);
  },
);
