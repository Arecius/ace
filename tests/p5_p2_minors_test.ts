import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed, type OperationResult } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { ManifestSchema, type Project } from '@/projects/schemas.ts';
import { ComposeSchema, type ComposeModel } from '@/stacks/plan.ts';
import type { SourceMaterializer } from '@/workspaces/contracts.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Installation } from '@/workspaces/schemas.ts';

function fixtureProject(): Project {
  return {
    manifest: ManifestSchema.parse({
      schemaVersion: 1,
      project: { id: 'create-fixture' },
      compose: { files: ['compose.yaml'] },
      defaults: { services: ['worker'] },
      repositories: { backend: { path: 'backend' }, library: { path: 'library' } },
      services: {
        worker: { repositories: ['backend'] },
        web: { repositories: ['library'] },
      },
      ports: {
        web: { service: 'worker', target: 8080, variable: 'ACE_PORT_WEB', preferred: 20000 },
        api: { service: 'worker', target: 8081, variable: 'ACE_PORT_API', preferred: 20001 },
      },
    }),
    manifestPath: '/primary/ace.yaml',
    root: '/primary',
    hash: 'fixture-hash',
  };
}

function installation(): Installation {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: 'create-fixture',
    primaryManifest: '/primary/ace.yaml',
    primaryRoot: '/primary',
    registeredAt: new Date().toISOString(),
  };
}

function source(result?: string): SourceMaterializer {
  return {
    async materialize({ project, workspace, repositories, branches }) {
      if (result) {
        return fail(result);
      }

      await Deno.mkdir(workspace.root, { recursive: true });
      await Deno.mkdir(join(workspace.root, '.ace'), { recursive: true });
      const markerPath = join(workspace.root, '.ace', 'workspace.json');
      await Deno.writeTextFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          installationId: workspace.installationId,
          workspaceId: workspace.id,
        }),
      );

      await Deno.writeTextFile(join(workspace.root, 'ace.yaml'), 'fixture');
      await Deno.writeTextFile(join(workspace.root, 'compose.yaml'), 'fixture');

      return succeed({
        project,
        repositories: Object.fromEntries(
          repositories.map((key) => [
            key,
            {
              primaryPath: join(project.root, project.manifest.repositories[key].path),
              workspacePath: join(workspace.root, project.manifest.repositories[key].path),
              branch: branches[key] ?? 'main',
              baseCommit: 'base',
            },
          ]),
        ),
        resources: [
          {
            kind: 'file' as const,
            id: markerPath,
            ownership: 'workspace' as const,
            persistent: false,
            createdByOperation: null,
            state: 'present' as const,
          },
          ...repositories.map((key) => ({
            kind: 'worktree' as const,
            id: join(workspace.root, key),
            ownership: 'workspace' as const,
            persistent: false,
            createdByOperation: null,
            state: 'present' as const,
          })),
        ],
      });
    },
  };
}

function model(): OperationResult<ComposeModel> {
  return succeed(ComposeSchema.parse({ services: { worker: {}, web: {} } }));
}

async function seedInstallation(state: ReturnType<typeof createState>): Promise<void> {
  await Deno.mkdir(state.directory, { recursive: true });

  const seeded = await state.update(crypto.randomUUID(), (registry) => {
    Object.assign(registry, {
      installations: { ...registry.installations, [installation().id]: installation() },
    });

    return succeed(undefined);
  });

  if (!seeded.success) {
    throw new Error(seeded.errors.join(','));
  }
}

Deno.test(
  "Create expansion rejects a workspace marker carrying another installation's or workspace's id",
  async () => {
    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));
    await seedInstallation(state);

    // Pre-create a workspace with correct IDs so expansion path is taken
    const Create = createCreate({
      state,
      trace: {
        invocationId: crypto.randomUUID(),
        projectId: null,
        workspaceId: null,
        report: {},
        emit: () => {},
      },
      source: source(),
      inspectHost: () => Promise.resolve(succeed({ daemonId: 'local', local: true, bindings: [] })),
      normalize: () => Promise.resolve(model()),
      available: () => Promise.resolve(true),
    });

    try {
      // First create a workspace normally
      const created = await Create.execute({
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: join(directory, 'feature'),
      });

      assert(created.success);

      // Now corrupt the marker with foreign IDs (another installation + another workspace)
      const foreignInstallationId = '22222222-2222-4222-8222-222222222222';
      const foreignWorkspaceId = '33333333-3333-4333-8333-333333333333';
      const markerPath = join(created.data.root, '.ace', 'workspace.json');

      await Deno.writeTextFile(
        markerPath,
        JSON.stringify({
          schemaVersion: 1,
          installationId: foreignInstallationId,
          workspaceId: foreignWorkspaceId,
        }),
      );

      // Expansion should be refused because the marker carries foreign IDs
      const expanded = await Create.execute({
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: created.data.root,
        expand: true,
      });

      assertEquals(expanded, { success: false, errors: ['workspace_root_invalid'] });
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);
