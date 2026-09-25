/* eslint-disable no-console */
import { join } from '@std/path';
import { fail, succeed, type OperationResult } from '@/core/operation.ts';
import { createState } from '@/infrastructure/state.ts';
import { ManifestSchema, type Project } from '@/projects/schemas.ts';
import { ComposeSchema, type ComposeModel } from '@/stacks/plan.ts';
import type { SourceMaterializer, WorkspaceHost } from '@/workspaces/contracts.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Installation, Registry } from '@/workspaces/schemas.ts';
import { probePort } from '@/workspaces/identity.ts';

function fixtureProject(): Project {
  return {
    manifest: ManifestSchema.parse({
      schemaVersion: 1,
      project: { id: 'allocation-fixture' },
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
    projectId: 'allocation-fixture',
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

  const fixedInstallation = installation();

  const seeded = await state.update(crypto.randomUUID(), (registry) => {
    Object.assign(registry, {
      installations: { ...registry.installations, [fixedInstallation.id]: fixedInstallation },
    });

    return succeed(undefined);
  });

  if (!seeded.success) {
    throw new Error(seeded.errors.join(','));
  }
}

async function main(): Promise<void> {
  const [stateDirectory, workspaceRoot, name] = Deno.args;

  if (!stateDirectory || !workspaceRoot || !name) {
    console.error('Usage: allocate-workspace <stateDirectory> <workspaceRoot> <name>');
    Deno.exit(0);
  }

  const state = createState(stateDirectory);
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
    inspectHost: () =>
      Promise.resolve(
        succeed<WorkspaceHost>({
          daemonId: 'local',
          local: true,
          bindings: [],
        }),
      ),
    normalize: () => Promise.resolve(model()),
    available: (port) => probePort(port, 'tcp'),
  });

  const result = await Create.execute({
    installation: installation(),
    project: fixtureProject(),
    name,
    root: workspaceRoot,
    services: ['worker'],
  });

  const registry = result.success ? await state.read() : { success: false, errors: [] };

  const output = {
    success: result.success,
    errors: result.errors,
    workspace:
      result.success && registry.success
        ? {
            id: result.data.id,
            name: result.data.name,
            namespace: result.data.composeProject,
            reservations: (registry as { success: true; data: Registry }).data.reservations
              .filter((r) => r.workspaceId === result.data.id)
              .map((r) => ({ port: r.port, key: r.key })),
          }
        : null,
  };

  console.log(JSON.stringify(output));
  Deno.exit(0);
}

main();
