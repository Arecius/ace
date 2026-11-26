import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { PlanSetup } from '@/projects/operations/plan-setup.ts';
import type { Project } from '@/projects/schemas.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

type Repository = {
  path: string;
  remote?: string;
  environmentFiles: { source: string; destination: string }[];
};

function planning() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: 'shop',
    workspaceId: null,
    report: {},
    emit: ({ event }) => {
      events.push(event as string);
    },
  };

  return { trace, events };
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
    await Deno.chmod(join(root, 'locked'), 0o755).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
}

async function errorsOf(project: Project): Promise<{ errors: RejectionError[]; events: string[] }> {
  const { trace, events } = planning();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => PlanSetup.execute({ project })),
    Rejection,
  );

  return { errors: rejection.errors, events };
}

const environmentFiles = [{ source: '.env.example', destination: '.env' }];

Deno.test('Projects.Setup.Plan lists the repositories and environment files that are missing', () =>
  withFolder(async (root) => {
    await Deno.mkdir(join(root, 'web'));
    await Deno.mkdir(join(root, 'docs'));
    await Deno.writeTextFile(join(root, 'docs', '.env'), 'KEPT=1\n');

    const project = projectOf(root, {
      web: { path: 'web', environmentFiles },
      docs: { path: 'docs', environmentFiles },
      api: { path: 'api', remote: 'git@example.com:shop/api.git', environmentFiles },
      admin: { path: 'admin', remote: 'git@example.com:shop/admin.git', environmentFiles: [] },
    });

    const { trace, events } = planning();

    assertEquals(await runWithTrace(trace, () => PlanSetup.execute({ project })), {
      repositories: ['admin', 'api'],
      environmentFiles: [join(root, 'api', '.env'), join(root, 'web', '.env')],
    });

    assertEquals(events, ['started', 'completed']);
  }),
);

Deno.test('Projects.Setup.Plan rejects an absent repository that has no remote', () =>
  withFolder(async (root) => {
    assertEquals(await errorsOf(projectOf(root, { api: { path: 'api', environmentFiles } })), {
      errors: [{ id: 'source_missing' }],
      events: ['started', 'rejected'],
    });
  }),
);

Deno.test('Projects.Setup.Plan rejects a repository whose path leaves the project', () =>
  withFolder(async (root) => {
    const outside = projectOf(root, {
      api: { path: '../outside', remote: 'git@example.com:shop/api.git', environmentFiles: [] },
    });

    assertEquals((await errorsOf(outside)).errors, [{ id: 'repository_path_invalid' }]);
  }),
);

Deno.test('Projects.Setup.Plan rejects a path it is not allowed to look at', () =>
  withFolder(async (root) => {
    await Deno.mkdir(join(root, 'locked', 'api'), { recursive: true });
    await Deno.chmod(join(root, 'locked'), 0o000);

    const locked = projectOf(root, {
      api: { path: 'locked/api', remote: 'git@example.com:shop/api.git', environmentFiles: [] },
    });

    assertEquals((await errorsOf(locked)).errors, [{ id: 'permission_required' }]);
  }),
);
