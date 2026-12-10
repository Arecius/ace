import { assertEquals, assertRejects } from '@std/assert';
import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { Select } from '@/workspaces/operations/select.ts';

const testRoot = Deno.env.get('ACE_TEST_ROOT') ?? '/tmp/ace-tests';

function selecting() {
  const events: string[] = [];

  const trace: Trace = {
    invocationId: 'invocation-1',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: ({ event, operation }) => {
      events.push(`${operation} ${event}`);
    },
  };

  return { trace, events };
}

// A project `shop` with one named workspace, `feature`, next to it.
async function withProject(
  run: (folders: { primary: string; workspaces: string; feature: string }) => Promise<void>,
): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await Deno.realPath(await Deno.makeTempDir({ dir: testRoot }));
  const primary = join(root, 'shop');
  const workspaces = join(root, 'shop-workspaces');
  const feature = join(workspaces, 'feature');

  try {
    await Deno.mkdir(primary);

    await Deno.writeTextFile(
      join(primary, 'ace.yaml'),
      [
        'schemaVersion: 1',
        'project: { id: shop }',
        'compose: { files: [compose.yaml] }',
        'defaults: { services: [web] }',
      ].join('\n'),
    );

    await Deno.mkdir(join(feature, '.ace'), { recursive: true });

    await Deno.writeTextFile(
      join(feature, '.ace', 'workspace.json'),
      JSON.stringify({
        schemaVersion: 1,
        project: 'shop',
        workspace: 'feature',
        primaryRoot: primary,
      }),
    );

    await run({ primary, workspaces, feature });
  } finally {
    await Deno.chmod(workspaces, 0o755).catch(() => {});
    await Deno.remove(root, { recursive: true });
  }
}

async function errorsOf(input: { directory: string; workspace?: string }) {
  const { trace, events } = selecting();

  const rejection = await assertRejects(
    () => runWithTrace(trace, () => Select.execute(input)),
    Rejection,
  );

  return { errors: rejection.errors, events };
}

Deno.test('Workspaces.Select gives the workspace the directory is in when none is named', () =>
  withProject(async ({ primary, feature }) => {
    const unnamed = selecting();
    const here = await runWithTrace(unnamed.trace, () => Select.execute({ directory: primary }));

    assertEquals(here.workspaceName, 'default');
    assertEquals(here.workspaceRoot, primary);

    assertEquals(unnamed.events, [
      'Workspaces.Select started',
      'Workspaces.Resolve started',
      'Projects.FetchManifest started',
      'Projects.FetchManifest completed',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Projects.FetchManifest started',
      'Projects.FetchManifest completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchLocalSetting started',
      'Git.FetchLocalSetting completed',
      'Projects.Load started',
      'Projects.Load completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Projects.FetchComposeName started',
      'Projects.FetchComposeName completed',
      'Workspaces.Resolve completed',
      'Workspaces.Select completed',
    ]);

    const same = await Select.execute({ directory: feature, workspace: 'feature' });

    assertEquals(same.workspaceName, 'feature');
    assertEquals(same.workspaceRoot, feature);
  }),
);

Deno.test('Workspaces.Select gives the named workspace of the same project, or its default', () =>
  withProject(async ({ primary, feature }) => {
    const named = selecting();

    const selected = await runWithTrace(named.trace, () =>
      Select.execute({ directory: primary, workspace: 'feature' }),
    );

    assertEquals(selected.workspaceName, 'feature');
    assertEquals(selected.workspaceRoot, feature);
    assertEquals(selected.projectRoot, primary);

    assertEquals(named.events, [
      'Workspaces.Select started',
      'Workspaces.Resolve started',
      'Projects.FetchManifest started',
      'Projects.FetchManifest completed',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.ListCheckoutsBehind started',
      'Git.ListCheckoutsBehind completed',
      'Projects.FetchManifest started',
      'Projects.FetchManifest completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchLocalSetting started',
      'Git.FetchLocalSetting completed',
      'Projects.Load started',
      'Projects.Load completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Projects.FetchComposeName started',
      'Projects.FetchComposeName completed',
      'Workspaces.Resolve completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchLocalSetting started',
      'Git.FetchLocalSetting completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Git.FetchLocalSetting started',
      'Git.FetchLocalSetting completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Workspaces.Resolve started',
      'Projects.FetchManifest started',
      'Projects.FetchManifest completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Projects.Load started',
      'Projects.Load completed',
      'Projects.Load started',
      'Projects.Load completed',
      'Projects.FetchComposeName started',
      'Projects.FetchComposeName completed',
      'Git.FetchRepositoryPlace started',
      'Git.FetchRepositoryPlace completed',
      'Workspaces.Resolve completed',
      'Workspaces.Select completed',
    ]);

    const primaryOne = await Select.execute({
      directory: feature,
      workspace: 'default',
    });

    assertEquals(primaryOne.workspaceName, 'default');
    assertEquals(primaryOne.workspaceRoot, primary);
  }),
);

Deno.test('Workspaces.Select rejects a missing directory and a workspace the project lacks', () =>
  withProject(async ({ primary }) => {
    assertEquals(await errorsOf({ directory: '' }), {
      errors: [{ id: 'directory_required' }],
      events: ['Workspaces.Select started', 'Workspaces.Select rejected'],
    });

    assertEquals(await errorsOf({ directory: primary, workspace: 'ghost' }), {
      errors: [{ id: 'workspace_not_found' }],
      events: [
        'Workspaces.Select started',
        'Workspaces.Resolve started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Projects.Load started',
        'Projects.Load completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchComposeName started',
        'Projects.FetchComposeName completed',
        'Workspaces.Resolve completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Git.FetchLocalSetting started',
        'Git.FetchLocalSetting completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Workspaces.Select rejected',
      ],
    });
  }),
);

Deno.test('Workspaces.Select passes on the rejection of Workspaces.Resolve', () =>
  withProject(async ({ workspaces }) => {
    assertEquals(await errorsOf({ directory: workspaces, workspace: 'feature' }), {
      errors: [{ id: 'project_required' }],
      events: [
        'Workspaces.Select started',
        'Workspaces.Resolve started',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Git.ListCheckoutsBehind started',
        'Git.ListCheckoutsBehind completed',
        'Git.FetchRepositoryPlace started',
        'Git.FetchRepositoryPlace completed',
        'Projects.FetchManifest started',
        'Projects.FetchManifest completed',
        'Workspaces.Resolve rejected',
        'Workspaces.Select rejected',
      ],
    });
  }),
);

Deno.test('Workspaces.Select rejects when the folder of the workspaces cannot be read', () =>
  withProject(async ({ primary, workspaces }) => {
    await Deno.chmod(workspaces, 0o000);

    assertEquals((await errorsOf({ directory: primary, workspace: 'feature' })).errors, [
      { id: 'permission_required' },
    ]);

    await Deno.chmod(workspaces, 0o755);
    await Deno.remove(workspaces, { recursive: true });
    await Deno.writeTextFile(workspaces, '');

    assertEquals((await errorsOf({ directory: primary, workspace: 'feature' })).errors, [
      { id: 'workspace_marker_invalid' },
    ]);
  }),
);
