import { assert, assertEquals } from '@std/assert';
import { join } from '@std/path';
import { fail, succeed, type OperationResult } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { ManifestSchema, type Project } from '@/projects/schemas.ts';
import { ComposeSchema, type ComposeModel } from '@/stacks/plan.ts';
import type { SourceMaterializer, WorkspaceHost } from '@/workspaces/contracts.ts';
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
  'Create reserves all ports after the workspace lock and persists materialized inventory',
  async () => {
    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));
    await seedInstallation(state);
    const events: string[] = [];
    const normalizedReservations: string[] = [];

    const Create = createCreate({
      state,
      trace: {
        invocationId: crypto.randomUUID(),
        projectId: null,
        workspaceId: null,
        report: {},
        emit: (entry) => events.push(String(entry.event)),
      },
      source: source(),
      inspectHost: () =>
        Promise.resolve(
          succeed<WorkspaceHost>({
            daemonId: 'local',
            local: true,
            bindings: [{ port: 20000, protocol: 'tcp' }],
          }),
        ),
      normalize: (_project, _workspace, reservations) => {
        normalizedReservations.push(reservations[0]?.daemonId ?? 'none');

        return Promise.resolve(model());
      },
      available: (port) => Promise.resolve(port !== 20001),
    });

    try {
      const result = await Create.execute({
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: join(directory, 'feature'),
        services: [],
        profiles: [],
      });

      assert(result.success);
      assertEquals(result.data.state, 'ready');
      assertEquals(result.data.selectedServices, ['worker']);
      assertEquals(Object.keys(result.data.repositories), ['backend']);
      assertEquals(events, ['started', 'completed']);
      assertEquals(normalizedReservations, ['unobserved-plan', 'local', 'local']);

      const registry = await state.read();
      assert(registry.success);
      assertEquals(
        registry.data.reservations.map((entry) => entry.port),
        [20002, 20003],
      );

      assertEquals(registry.data.workspaces[result.data.id].resources.length, 2);
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);

Deno.test(
  'Create expansion preserves existing branches and adds roots only after materialization',
  async () => {
    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));
    await seedInstallation(state);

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
      const first = await Create.execute({
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: join(directory, 'feature'),
        branches: { backend: 'first' },
      });

      assert(first.success);

      const expanded = await Create.execute({
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: first.data.root,
        services: ['web'],
        branches: { library: 'second' },
        expand: true,
      });

      assert(expanded.success);
      assertEquals(expanded.data.root, first.data.root);
      assertEquals(expanded.data.selectedServices, ['worker', 'web']);
      assertEquals(expanded.data.repositories.backend.branch, 'first');
      assertEquals(expanded.data.repositories.library.branch, 'second');
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);

Deno.test(
  'Create rejects conflicting branch changes and duplicate nondefault names before mutation',
  async () => {
    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));
    await seedInstallation(state);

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
      const input = {
        installation: installation(),
        project: fixtureProject(),
        name: 'feature',
        root: join(directory, 'feature'),
        branches: { backend: 'first' },
      };

      const created = await Create.execute(input);
      assert(created.success);

      assertEquals(
        await Create.execute({ ...input, branches: { backend: 'changed' }, expand: true }),
        {
          success: false,
          errors: ['branch_conflict'],
        },
      );

      assertEquals(await Create.execute(input), { success: false, errors: ['workspace_exists'] });
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);

Deno.test(
  'Create retains failed workspace identity and reservations after materialization fails',
  async () => {
    const directory = await Deno.makeTempDir({ dir: '/private/tmp/ace-tests' });
    const state = createState(join(directory, 'state'));
    await seedInstallation(state);

    const Create = createCreate({
      state,
      trace: {
        invocationId: crypto.randomUUID(),
        projectId: null,
        workspaceId: null,
        report: {},
        emit: () => {},
      },
      source: source('source_failed'),
      inspectHost: () => Promise.resolve(succeed({ daemonId: 'local', local: true, bindings: [] })),
      normalize: () => Promise.resolve(model()),
      available: () => Promise.resolve(true),
    });

    try {
      assertEquals(
        await Create.execute({
          installation: installation(),
          project: fixtureProject(),
          name: 'feature',
          root: join(directory, 'feature'),
        }),
        { success: false, errors: ['source_failed'] },
      );

      const registry = await state.read();
      assert(registry.success);
      assertEquals(Object.values(registry.data.workspaces)[0].state, 'failed');
      assertEquals(registry.data.reservations.length, 2);
    } finally {
      await Deno.remove(directory, { recursive: true });
    }
  },
);
