import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { Resolve } from '@/workspaces/operations/resolve.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

function resolving() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ event }) => {
      events.push(event as string);
    },
  };

  return { trace, events };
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

async function writeProject(folder: string, id: string, projectDirectory = '.'): Promise<void> {
  await Deno.mkdir(folder, { recursive: true });

  await Deno.writeTextFile(
    join(folder, 'ace.yaml'),
    [
      'schemaVersion: 1',
      `project: { id: ${id} }`,
      `compose: { files: [compose.yaml], projectDirectory: ${projectDirectory} }`,
      'defaults: { services: [web] }',
    ].join('\n'),
  );

  await Deno.writeTextFile(join(folder, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
}

async function writeMarker(folder: string, contents: string): Promise<void> {
  await Deno.mkdir(join(folder, '.ace'), { recursive: true });
  await Deno.writeTextFile(join(folder, '.ace', 'workspace.json'), contents);
}

function marker(project: string, primaryRoot: string): string {
  return JSON.stringify({ schemaVersion: 1, project, workspace: 'feature', primaryRoot });
}

async function errorsOf(
  directory: string,
): Promise<{ errors: RejectionError[]; events: string[] }> {
  const { trace, events } = resolving();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Resolve.execute({ directory })),
    Rejection,
  );

  return { errors: rejection.errors, events };
}

Deno.test('Workspaces.Resolve finds the default workspace from a folder inside it', () =>
  withFolder(async (root) => {
    const project = join(root, 'shop');

    await writeProject(project, 'shop');
    await Deno.mkdir(join(project, 'src', 'deep'), { recursive: true });

    const { trace, events } = resolving();

    const resolved = await runWithTrace(trace, () =>
      Resolve.execute({ directory: join(project, 'src', 'deep') }),
    );

    assertEquals(Object.keys(resolved), [
      'project',
      'manifest',
      'projectRoot',
      'projectPath',
      'workspaceName',
      'workspaceRoot',
      'worktreeRoot',
      'composeProject',
      'repositoryRoots',
    ]);

    assertEquals(resolved.manifest.project.id, 'shop');
    assertEquals(resolved.project.manifestPath, join(project, 'ace.yaml'));
    assertEquals(resolved.projectRoot, project);
    assertEquals(resolved.projectPath, '');
    assertEquals(resolved.workspaceName, 'default');
    assertEquals(resolved.workspaceRoot, project);
    assertEquals(resolved.worktreeRoot, project);
    assertEquals(resolved.repositoryRoots, []);

    assertEquals(
      resolved.composeProject,
      await composeProjectName({ project: 'shop', workspace: 'default', folder: project }),
    );

    // Workspaces.Resolve around eleven reads of Git's files, six reads of an ace.yaml to place the
    // folder, Projects.Load and Projects.FetchComposeName.
    assertEquals(events, [
      'started',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'started',
      'completed',
      'completed',
    ]);
  }),
);

Deno.test('Workspaces.Resolve gives a named workspace the manifest of its primary', () =>
  withFolder(async (root) => {
    const primary = join(root, 'shop');
    const workspace = join(root, 'shop-workspaces', 'feature');

    await writeProject(primary, 'shop');
    await writeMarker(workspace, marker('shop', primary));

    const resolved = await Resolve.execute({ directory: workspace });

    assertEquals(resolved.workspaceName, 'feature');
    assertEquals(resolved.workspaceRoot, workspace);
    assertEquals(resolved.projectRoot, primary);
    assertEquals(resolved.project.manifestPath, join(primary, 'ace.yaml'));
    assertEquals(resolved.project.directory, workspace);
  }),
);

Deno.test(
  'Workspaces.Resolve finds stack repository roots from the Compose project directory',
  () =>
    withFolder(async (root) => {
      const directory = join(root, 'services', 'shop');

      await Deno.mkdir(join(root, '.git'));
      await writeProject(directory, 'shop', '..');

      const resolved = await Resolve.execute({ directory });

      assertEquals(resolved.project.root, join(root, 'services'));
      assertEquals(resolved.projectPath, join('services', 'shop'));
      assertEquals(resolved.repositoryRoots, [root]);
    }),
);

Deno.test('Workspaces.Resolve rejects a missing directory before it reads anything', async () => {
  assertEquals(await errorsOf(''), {
    errors: [{ id: 'directory_required' }],
    events: ['started', 'rejected'],
  });
});

Deno.test('Workspaces.Resolve rejects a folder with no project at or above it', () =>
  withFolder(async (root) => {
    await Deno.mkdir(join(root, 'empty', 'inner'), { recursive: true });

    assertEquals((await errorsOf(join(root, 'empty', 'inner'))).errors, [
      { id: 'project_required' },
    ]);
  }),
);

Deno.test('Workspaces.Resolve rejects a workspace whose primary has no ace.yaml', () =>
  withFolder(async (root) => {
    const workspace = join(root, 'feature');

    await Deno.mkdir(join(root, 'gone'));
    await writeMarker(workspace, marker('shop', join(root, 'gone')));

    assertEquals((await errorsOf(workspace)).errors, [{ id: 'project_required' }]);
  }),
);

Deno.test('Workspaces.Resolve rejects a marker it cannot use', () =>
  withFolder(async (root) => {
    const broken = join(root, 'broken');
    const foreign = join(root, 'foreign');

    await writeMarker(broken, '{ not json');
    await writeMarker(foreign, JSON.stringify({ schemaVersion: 2 }));

    assertEquals((await errorsOf(broken)).errors, [{ id: 'workspace_marker_invalid' }]);
    assertEquals((await errorsOf(foreign)).errors, [{ id: 'workspace_marker_invalid' }]);
  }),
);

Deno.test('Workspaces.Resolve rejects a marker that names another project', () =>
  withFolder(async (root) => {
    const workspace = join(root, 'feature');

    await writeProject(workspace, 'shop');
    await writeMarker(workspace, marker('blog', root));

    assertEquals((await errorsOf(workspace)).errors, [{ id: 'workspace_project_mismatch' }]);
  }),
);

Deno.test('Workspaces.Resolve passes on the rejection of an ace.yaml that cannot be used', () =>
  withFolder(async (root) => {
    await Deno.writeTextFile(join(root, 'ace.yaml'), 'schemaVersion: 1\n');

    assertEquals((await errorsOf(root)).errors, [{ id: 'manifest_invalid' }]);
  }),
);

Deno.test('Workspaces.Resolve tells a refused read from any other system refusal', () =>
  withFolder(async (root) => {
    const unreadable = join(root, 'unreadable');

    await writeMarker(unreadable, marker('shop', root));
    await Deno.chmod(join(unreadable, '.ace', 'workspace.json'), 0o000);
    await Deno.writeTextFile(join(root, 'file'), '');

    assertEquals((await errorsOf(unreadable)).errors, [{ id: 'permission_required' }]);
    assertEquals((await errorsOf(join(root, 'file', 'inner'))).errors, [
      { id: 'workspace_resolution_failed' },
    ]);
  }),
);
