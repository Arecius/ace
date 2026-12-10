import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { Setup } from '@/projects/operations/setup.ts';
import type { Project } from '@/projects/schemas.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';
const remote = 'git@example.com:shop/api.git';
const environmentFiles = [{ source: '.env.example', destination: 'config/.env' }];

type Repository = {
  path: string;
  remote?: string;
  environmentFiles: { source: string; destination: string }[];
};

// Git that clones by writing the folder with its example file, or refuses with `exitCode`.
function setting({ exitCode = 0, signal = new AbortController().signal } = {}) {
  const events: string[] = [];
  const commands: string[][] = [];
  const report: Record<string, unknown> = {};

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: null,
    report,
    emit: ({ event, operation }) => {
      events.push(`${operation} ${event}`);
    },
  };

  const runner = {
    run: async ({ argv }: { argv: string[] }) => {
      commands.push(argv);

      if (argv[0] === '--version') {
        return { exitCode: 0, stdout: 'git version 2.36.0\n', stderr: '' };
      }

      if (!exitCode) {
        await Deno.mkdir(argv[argv.length - 1]);
        await Deno.writeTextFile(join(argv[argv.length - 1], '.env.example'), 'CLONED=1\n');
      }

      return { exitCode, stdout: '', stderr: exitCode ? 'fatal: no such remote' : '' };
    },
  } as unknown as ProcessRunner;

  return { trace, dependencies: { runner, signal }, events, commands, report };
}

function projectOf(root: string, repositories: Record<string, Repository>): Project {
  return { root, manifest: { repositories } } as unknown as Project;
}

async function withFolder(run: (root: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

// A project whose only repository, `web`, is there with its example file.
async function withWeb(run: (root: string, project: Project) => Promise<void>): Promise<void> {
  await withFolder(async (root) => {
    await Deno.mkdir(join(root, 'web'));
    await Deno.writeTextFile(join(root, 'web', '.env.example'), 'WEB=1\n');

    await run(root, projectOf(root, { web: { path: 'web', environmentFiles } }));
  });
}

Deno.test('Projects.Setup clones what is missing and copies the environment files', () =>
  withFolder(async (root) => {
    await Deno.mkdir(join(root, 'web'));
    await Deno.writeTextFile(join(root, 'web', '.env.example'), 'WEB=1\n');

    const project = projectOf(root, {
      web: { path: 'web', environmentFiles },
      api: { path: 'api', remote, environmentFiles },
    });

    const { trace, events, commands, report, dependencies } = setting();
    const copied = [join(root, 'api', 'config', '.env'), join(root, 'web', 'config', '.env')];

    assertEquals(await runWithTrace(trace, () => Setup.execute({ ...dependencies, project })), {
      plan: { repositories: ['api'], environmentFiles: copied },
      cloned: ['api'],
      environmentFiles: copied,
    });

    // The inventory is in what it returns; nothing is written beside it.
    assertEquals(report, {});
    // Git is asked for its version once, before the first use of it.
    assertEquals(commands, [['--version'], ['clone', '--', remote, join(root, 'api')]]);
    assertEquals(await Deno.readTextFile(copied[0]), 'CLONED=1\n');
    assertEquals(await Deno.readTextFile(copied[1]), 'WEB=1\n');
    assertEquals((await Deno.stat(copied[1])).mode! % 0o1000, 0o600);

    assertEquals(events, [
      'Projects.Setup started',
      'Projects.Setup.Plan started',
      'Projects.Setup.Plan completed',
      'Projects.Setup planned',
      'Git.Clone started',
      'Git.Clone completed',
      'Projects.Setup completed',
    ]);

    const again = setting();

    assertEquals(
      await runWithTrace(again.trace, () => Setup.execute({ ...again.dependencies, project })),
      {
        plan: { repositories: [], environmentFiles: [] },
        cloned: [],
        environmentFiles: [],
      },
    );

    assertEquals(again.commands, []);
  }),
);

Deno.test('Projects.Setup passes on the rejection of its plan and starts nothing', () =>
  withFolder(async (root) => {
    const { trace, events, commands, report, dependencies } = setting();
    const project = projectOf(root, { api: { path: 'api', environmentFiles: [] } });

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => Setup.execute({ ...dependencies, project })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'source_missing' }]);
    assertEquals(commands, []);
    assertEquals(rejection.fields, {});
    assertEquals(report, {});

    assertEquals(events, [
      'Projects.Setup started',
      'Projects.Setup.Plan started',
      'Projects.Setup.Plan rejected',
      'Projects.Setup rejected',
    ]);

    const outside = projectOf(root, { api: { path: '../api', remote, environmentFiles: [] } });

    assertEquals(
      (
        await assertRejects(
          () => Setup.execute({ ...setting().dependencies, project: outside }),
          Rejection,
        )
      ).errors,
      [{ id: 'repository_path_invalid' }],
    );
  }),
);

Deno.test('Projects.Setup rejects with what Git said when a clone fails', () =>
  withFolder(async (root) => {
    const { trace, report, dependencies } = setting({ exitCode: 128 });
    const project = projectOf(root, { api: { path: 'api', remote, environmentFiles } });

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => Setup.execute({ ...dependencies, project })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'source_missing' }]);

    assertEquals(rejection.details, {
      stderr: 'fatal: no such remote',
      exitCode: 128,
      truncated: false,
      tool: 'git',
    });

    assertEquals(rejection.fields, { setup: { cloned: [], environmentFiles: [] } });
    assertEquals(report, {});
  }),
);

Deno.test('Projects.Setup rejects an environment file whose source is missing or not a file', () =>
  withWeb(async (root, project) => {
    const source = join(root, 'web', '.env.example');

    await Deno.remove(source);

    assertEquals(
      (await assertRejects(() => Setup.execute({ ...setting().dependencies, project }), Rejection))
        .errors,
      [{ id: 'source_missing' }],
    );

    await Deno.mkdir(source);

    const folder = setting();

    const invalid = await assertRejects(
      () => runWithTrace(folder.trace, () => Setup.execute({ ...folder.dependencies, project })),
      Rejection,
    );

    assertEquals(invalid.errors, [{ id: 'source_path_invalid' }]);
    assertEquals(invalid.fields, { setup: { cloned: [], environmentFiles: [] } });
    assertEquals(folder.report, {});
  }),
);

Deno.test('Projects.Setup rejects an environment file it is not allowed to read', () =>
  withWeb(async (root, project) => {
    await Deno.chmod(join(root, 'web', '.env.example'), 0o000);

    assertEquals(
      (await assertRejects(() => Setup.execute({ ...setting().dependencies, project }), Rejection))
        .errors,
      [{ id: 'permission_required' }],
    );
  }),
);

Deno.test('Projects.Setup rejects a cancelled run before it copies anything', () =>
  withWeb(async (root, project) => {
    const controller = new AbortController();

    controller.abort();

    const { trace, report, events, dependencies } = setting({ signal: controller.signal });

    const rejection = await assertRejects(
      () => runWithTrace(trace, () => Setup.execute({ ...dependencies, project })),
      Rejection,
    );

    assertEquals(rejection.errors, [{ id: 'operation_cancelled' }]);
    assertEquals(rejection.fields, { setup: { cloned: [], environmentFiles: [] } });
    assertEquals(report, {});
    assertEquals(events[events.length - 1], 'Projects.Setup rejected');

    assertEquals(
      await Deno.stat(join(root, 'web', 'config', '.env')).catch((error) => error.name),
      'NotFound',
    );
  }),
);

Deno.test('Projects.Setup names a file the system could not use apart from a missing source', () =>
  withWeb(async (root) => {
    // `config` is a file where the destination needs a folder.
    await Deno.mkdir(join(root, 'web', 'config'), { recursive: true });
    await Deno.remove(join(root, 'web', 'config'));
    await Deno.writeTextFile(join(root, 'web', 'config'), 'not a folder\n');

    const project = projectOf(root, {
      web: {
        path: 'web',
        environmentFiles: [{ source: '.env.example', destination: 'config/sub/.env' }],
      },
    });

    assertEquals(
      (await assertRejects(() => Setup.execute({ ...setting().dependencies, project }), Rejection))
        .errors,
      [{ id: 'setup_file_failed' }],
    );
  }),
);

// Runs `run` with `Deno.open` answering the source file (opened to read) through `wrap`.
async function withSourceOpened(
  wrap: (file: Deno.FsFile) => unknown,
  run: () => Promise<void>,
): Promise<void> {
  const { open } = Deno;

  Deno.open = (async (path: string | URL, options?: Deno.OpenOptions) => {
    const file = await open(path, options);

    return options?.read && !options.write ? wrap(file) : file;
  }) as typeof Deno.open;

  try {
    await run();
  } finally {
    Deno.open = open;
  }
}

Deno.test('Projects.Setup closes the source file when it cannot be examined', () =>
  withWeb(async (_root, project) => {
    let closed = 0;

    await withSourceOpened(
      (file) => ({
        stat: () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
        close: () => {
          closed += 1;
          file.close();
        },
      }),
      async () => {
        const rejection = await assertRejects(
          () => Setup.execute({ ...setting().dependencies, project }),
          Rejection,
        );

        assertEquals(rejection.errors, [{ id: 'setup_file_failed' }]);
      },
    );

    assertEquals(closed, 1);
  }),
);

Deno.test('Projects.Setup keeps the reason of a failed copy when the partial file stays', () =>
  withWeb(async (root, project) => {
    const { remove } = Deno;

    Deno.remove = (() =>
      Promise.reject(new Deno.errors.PermissionDenied('cannot remove'))) as typeof Deno.remove;

    try {
      await withSourceOpened(
        (file) => ({
          stat: () => file.stat(),
          read: () => Promise.reject(Object.assign(new Error('EIO'), { code: 'EIO' })),
          close: () => file.close(),
        }),
        async () => {
          const rejection = await assertRejects(
            () => Setup.execute({ ...setting().dependencies, project }),
            Rejection,
          );

          assertEquals(rejection.errors, [{ id: 'setup_file_failed' }]);
        },
      );
    } finally {
      Deno.remove = remove;
    }

    await Deno.remove(join(root, 'web', 'config', '.env'));
  }),
);
