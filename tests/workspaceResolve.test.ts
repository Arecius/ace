import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { canonical } from '@/infrastructure/paths.ts';
import { runWithTrace, type Trace } from '@/core/trace.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import { listNamedWorkspaces } from '@/workspaces/queries/listNamedWorkspaces.ts';
import { Resolve } from '@/workspaces/operations/resolve.ts';
import { testRoot } from './helpers/testRoot.ts';
import { resultOf } from './helpers/result.ts';

async function composeNameOf(input: {
  project: string;
  workspace: string;
  folder: string;
}): Promise<string> {
  const result = await resultOf(() => composeProjectName(input));

  assert(result.success);

  return result.data;
}

function manifestText(id: string, extra: string[] = []): string {
  return [
    'schemaVersion: 1',
    `project: { id: ${id} }`,
    'compose: { files: [compose.yaml] }',
    'defaults: { services: [web] }',
    ...extra,
  ].join('\n');
}

async function writeProject(root: string, id: string, extra: string[] = []): Promise<void> {
  await Deno.mkdir(root, { recursive: true });
  await Deno.writeTextFile(join(root, 'ace.yaml'), manifestText(id, extra));
  await Deno.writeTextFile(join(root, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
}

async function writeMarker(root: string, marker: unknown): Promise<void> {
  await Deno.mkdir(join(root, '.ace'), { recursive: true });
  await Deno.writeTextFile(join(root, '.ace', 'workspace.json'), JSON.stringify(marker));
}

async function withFixture(run: (root: string) => Promise<void>): Promise<void> {
  await Deno.mkdir(testRoot, { recursive: true });

  const root = await canonical(await Deno.makeTempDir({ dir: testRoot }));

  try {
    await run(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function resolver() {
  const events: Record<string, unknown>[] = [];

  const trace: Trace = {
    invocationId: 'invocation',
    projectId: null,
    workspaceId: null,
    report: {},
    emit: (event) => {
      events.push(event);
    },
  };

  return { trace, events };
}

Deno.test('a directory under ace.yaml without a marker is the default workspace', async () => {
  await withFixture(async (root) => {
    const project = join(root, 'shop');
    await writeProject(project, 'shop');
    await Deno.mkdir(join(project, 'src', 'deep'), { recursive: true });

    const { trace, events } = resolver();

    const result = await resultOf(() =>
      runWithTrace(trace, () => Resolve.execute({ directory: join(project, 'src', 'deep') })),
    );

    assertEquals(result.success, true);

    if (!result.success) {
      return;
    }

    assertEquals(result.data.projectRoot, project);
    assertEquals(result.data.workspaceName, 'default');
    assertEquals(result.data.workspaceRoot, project);
    assertEquals(result.data.manifest.project.id, 'shop');
    assertEquals(
      result.data.composeProject,
      await composeNameOf({ project: 'shop', workspace: 'default', folder: project }),
    );

    assertEquals(
      events.map((event) => [event.operation, event.event]),
      [
        ['Workspaces.Resolve', 'started'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Git.ListCheckoutsBehind', 'started'],
        ['Git.ListCheckoutsBehind', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Git.ListCheckoutsBehind', 'started'],
        ['Git.ListCheckoutsBehind', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Git.ListCheckoutsBehind', 'started'],
        ['Git.ListCheckoutsBehind', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Git.ListCheckoutsBehind', 'started'],
        ['Git.ListCheckoutsBehind', 'completed'],
        ['Projects.FetchManifest', 'started'],
        ['Projects.FetchManifest', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Git.FetchLocalSetting', 'started'],
        ['Git.FetchLocalSetting', 'completed'],
        ['Projects.Load', 'started'],
        ['Projects.Load', 'completed'],
        ['Git.FetchRepositoryPlace', 'started'],
        ['Git.FetchRepositoryPlace', 'completed'],
        ['Projects.FetchComposeName', 'started'],
        ['Projects.FetchComposeName', 'completed'],
        ['Workspaces.Resolve', 'completed'],
      ],
    );
  });
});

Deno.test('a marker makes its tree the named workspace of the project', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const checkout = join(root, 'shop-workspaces', 'feature-x');
    await writeProject(primary, 'shop');
    await writeProject(checkout, 'shop');
    await writeMarker(checkout, {
      schemaVersion: 1,
      project: 'shop',
      workspace: 'feature-x',
      primaryRoot: primary,
    });

    await Deno.mkdir(join(checkout, 'app'), { recursive: true });

    const result = await resultOf(() => Resolve.execute({ directory: join(checkout, 'app') }));

    assertEquals(result.success, true);

    if (!result.success) {
      return;
    }

    assertEquals(result.data.projectRoot, primary);
    assertEquals(result.data.workspaceName, 'feature-x');
    assertEquals(result.data.workspaceRoot, checkout);
    assertEquals(
      result.data.composeProject,
      await composeNameOf({ project: 'shop', workspace: 'feature-x', folder: checkout }),
    );
  });
});

Deno.test(
  'a marker workspace without its own ace.yaml reads the manifest from primaryRoot',
  async () => {
    await withFixture(async (root) => {
      const primary = join(root, 'shop');
      const checkout = join(root, 'shop-workspaces', 'multi');
      await writeProject(primary, 'shop');
      await Deno.mkdir(join(checkout, 'api'), { recursive: true });
      await writeMarker(checkout, {
        schemaVersion: 1,
        project: 'shop',
        workspace: 'multi',
        primaryRoot: primary,
      });

      const result = await resultOf(() => Resolve.execute({ directory: join(checkout, 'api') }));

      assertEquals(result.success && result.data.manifest.project.id, 'shop');
      assertEquals(result.success && result.data.workspaceRoot, checkout);
      assertEquals(result.success && result.data.projectRoot, primary);
    });
  },
);

Deno.test('a marker for a different project is rejected', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const checkout = join(root, 'shop-workspaces', 'feature-x');
    await writeProject(primary, 'shop');
    await writeProject(checkout, 'shop');
    await writeMarker(checkout, {
      schemaVersion: 1,
      project: 'other',
      workspace: 'feature-x',
      primaryRoot: primary,
    });

    const { trace, events } = resolver();

    const result = await resultOf(() =>
      runWithTrace(trace, () => Resolve.execute({ directory: checkout })),
    );

    assertEquals(result, { success: false, errors: [{ id: 'workspace_project_mismatch' }] });
    assertEquals(events.at(-1)?.event, 'rejected');
  });
});

Deno.test('a marker that is not valid JSON or has the wrong shape is rejected', async () => {
  await withFixture(async (root) => {
    const project = join(root, 'shop');
    await writeProject(project, 'shop');
    await Deno.mkdir(join(project, '.ace'));
    await Deno.writeTextFile(join(project, '.ace', 'workspace.json'), '{ not json');

    assertEquals(await resultOf(() => Resolve.execute({ directory: project })), {
      success: false,
      errors: [{ id: 'workspace_marker_invalid' }],
    });

    // The old registry-based marker shape is not the new one.
    await writeMarker(project, {
      schemaVersion: 1,
      installationId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
    });

    assertEquals(await resultOf(() => Resolve.execute({ directory: project })), {
      success: false,
      errors: [{ id: 'workspace_marker_invalid' }],
    });
  });
});

Deno.test('a directory with no ace.yaml above it needs a project', async () => {
  await withFixture(async (root) => {
    await Deno.mkdir(join(root, 'empty', 'inner'), { recursive: true });

    assertEquals(
      await resultOf(() => Resolve.execute({ directory: join(root, 'empty', 'inner') })),
      {
        success: false,
        errors: [{ id: 'project_required' }],
      },
    );
  });
});

Deno.test(
  'listing returns the named workspaces with a valid marker for the project, sorted',
  async () => {
    await withFixture(async (root) => {
      const primary = join(root, 'shop');
      await writeProject(primary, 'shop');

      const workspaces = join(root, 'shop-workspaces');

      for (const name of ['zeta', 'alpha', 'mid']) {
        await Deno.mkdir(join(workspaces, name), { recursive: true });
        await writeMarker(join(workspaces, name), {
          schemaVersion: 1,
          project: 'shop',
          workspace: name,
          primaryRoot: primary,
        });
      }

      // Ignored: no marker, another project's marker, a broken marker and a plain file.
      await Deno.mkdir(join(workspaces, 'plain'));
      await Deno.mkdir(join(workspaces, 'foreign'));
      await writeMarker(join(workspaces, 'foreign'), {
        schemaVersion: 1,
        project: 'other',
        workspace: 'foreign',
        primaryRoot: primary,
      });

      await Deno.mkdir(join(workspaces, 'broken', '.ace'), { recursive: true });
      await Deno.writeTextFile(join(workspaces, 'broken', '.ace', 'workspace.json'), 'nope');
      await Deno.writeTextFile(join(workspaces, 'notes.txt'), 'x');

      const resolved = await resultOf(() => Resolve.execute({ directory: primary }));

      assertEquals(resolved.success, true);

      if (!resolved.success) {
        return;
      }

      assertEquals(await resultOf(() => listNamedWorkspaces(resolved.data)), {
        success: true,
        data: ['alpha', 'mid', 'zeta'],
        errors: [],
      });
    });
  },
);

Deno.test('listing honours workspaces.root and an absent root lists nothing', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    await writeProject(primary, 'shop', ['workspaces: { root: ../elsewhere }']);

    const resolved = await resultOf(() => Resolve.execute({ directory: primary }));

    assertEquals(resolved.success, true);

    if (!resolved.success) {
      return;
    }

    assertEquals(await resultOf(() => listNamedWorkspaces(resolved.data)), {
      success: true,
      data: [],
      errors: [],
    });

    await Deno.mkdir(join(root, 'elsewhere', 'one'), { recursive: true });
    await writeMarker(join(root, 'elsewhere', 'one'), {
      schemaVersion: 1,
      project: 'shop',
      workspace: 'one',
      primaryRoot: primary,
    });

    assertEquals(await resultOf(() => listNamedWorkspaces(resolved.data)), {
      success: true,
      data: ['one'],
      errors: [],
    });
  });
});

Deno.test('a project nested inside a named workspace resolves to the nested project', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const checkout = join(root, 'shop-workspaces', 'feature-x');
    const nested = join(checkout, 'tools', 'admin');
    await writeProject(primary, 'shop');
    await writeProject(nested, 'admin');
    await writeMarker(checkout, {
      schemaVersion: 1,
      project: 'shop',
      workspace: 'feature-x',
      primaryRoot: primary,
    });

    const result = await resultOf(() => Resolve.execute({ directory: join(nested, 'src') }));

    assertEquals(result.success, true);

    if (!result.success) {
      return;
    }

    assertEquals(result.data.manifest.project.id, 'admin');
    assertEquals(result.data.workspaceName, 'default');
    assertEquals(result.data.workspaceRoot, nested);
    assertEquals(result.data.projectRoot, nested);
  });
});

Deno.test('a malformed marker above a nearer ace.yaml is ignored', async () => {
  await withFixture(async (root) => {
    const project = join(root, 'stray', 'shop');
    await writeProject(project, 'shop');
    await Deno.mkdir(join(root, 'stray', '.ace'), { recursive: true });
    await Deno.writeTextFile(join(root, 'stray', '.ace', 'workspace.json'), '{ not json');

    const result = await resultOf(() => Resolve.execute({ directory: project }));

    assertEquals(result.success && result.data.workspaceName, 'default');
    assertEquals(result.success && result.data.projectRoot, project);
  });
});

Deno.test('a marker and an ace.yaml in the same folder make a named workspace', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const checkout = join(root, 'shop-workspaces', 'feature-x');
    await writeProject(primary, 'shop');
    await writeProject(checkout, 'shop');
    await writeMarker(checkout, {
      schemaVersion: 1,
      project: 'shop',
      workspace: 'feature-x',
      primaryRoot: primary,
    });

    const result = await resultOf(() => Resolve.execute({ directory: checkout }));

    assertEquals(result.success && result.data.workspaceName, 'feature-x');
    assertEquals(result.success && result.data.workspaceRoot, checkout);
  });
});

Deno.test('a marker name must be a valid workspace name and not default', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const checkout = join(root, 'shop-workspaces', 'x');
    await writeProject(primary, 'shop');
    await Deno.mkdir(checkout, { recursive: true });

    for (const workspace of ['default', 'Feature', '1abc', 'a'.repeat(41), 'a b']) {
      await writeMarker(checkout, {
        schemaVersion: 1,
        project: 'shop',
        workspace,
        primaryRoot: primary,
      });

      assertEquals(await resultOf(() => Resolve.execute({ directory: checkout })), {
        success: false,
        errors: [{ id: 'workspace_marker_invalid' }],
      });
    }
  });
});

Deno.test(
  'listing ignores a folder whose marker workspace differs from the folder name',
  async () => {
    await withFixture(async (root) => {
      const primary = join(root, 'shop');
      await writeProject(primary, 'shop');
      await writeMarker(join(root, 'shop-workspaces', 'alpha'), {
        schemaVersion: 1,
        project: 'shop',
        workspace: 'beta',
        primaryRoot: primary,
      });

      await writeMarker(join(root, 'shop-workspaces', 'good'), {
        schemaVersion: 1,
        project: 'shop',
        workspace: 'good',
        primaryRoot: primary,
      });

      const resolved = await resultOf(() => Resolve.execute({ directory: primary }));

      assert(resolved.success);
      assertEquals(await resultOf(() => listNamedWorkspaces(resolved.data)), {
        success: true,
        data: ['good'],
        errors: [],
      });
    });
  },
);

Deno.test('listing ignores a marker whose primary root is another checkout', async () => {
  await withFixture(async (root) => {
    const primary = join(root, 'shop');
    const lookalike = join(root, 'shop-copy');
    await writeProject(primary, 'shop');
    await writeProject(lookalike, 'shop');

    for (const [name, primaryRoot] of [
      ['mine', primary],
      ['theirs', lookalike],
    ]) {
      await writeMarker(join(root, 'shop-workspaces', name), {
        schemaVersion: 1,
        project: 'shop',
        workspace: name,
        primaryRoot,
      });
    }

    const resolved = await resultOf(() => Resolve.execute({ directory: primary }));

    assert(resolved.success);
    assertEquals(await resultOf(() => listNamedWorkspaces(resolved.data)), {
      success: true,
      data: ['mine'],
      errors: [],
    });
  });
});
