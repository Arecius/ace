import { dirname, resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';
import { loadProject } from '@/projects/load.ts';
import { probePort } from '@/workspaces/identity.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import type { Arguments } from './arguments.ts';

export async function createWorkspace({
  input,
  installation,
  state,
  trace,
  runner,
  signal,
  cwd,
}: {
  input: Arguments;
  installation: Installation;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  cwd: string;
}): Promise<OperationResult<Workspace>> {
  const [, action, name, ...extra] = input.command;

  if (!name || extra.length || input.workspace || (action === 'expand' && input.root)) {
    return fail('arguments_invalid');
  }

  const loaded = await loadProject(installation.primaryManifest);

  if (!loaded.success) {
    return loaded;
  }

  const project = loaded.data;

  const configuredRoot =
    project.manifest.workspaces.root ?? `../${installation.projectId}-workspaces`;

  let root =
    name === 'default'
      ? installation.primaryRoot
      : resolve(dirname(installation.primaryManifest), configuredRoot, name);

  if (input.root) {
    root = resolve(cwd, input.root);
  }

  if (action === 'expand') {
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const existing = Object.values(registry.data.workspaces).find(
      (workspace) => workspace.installationId === installation.id && workspace.name === name,
    );

    if (!existing) {
      return fail('workspace_not_found');
    }

    root = existing.root;
  }

  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });
  const source = createSourceMaterializer({ state, trace, runner, signal });
  const inspectHost = createHostInspector(createDocker({ runner, signal }));

  const Create = createCreate({
    state,
    trace,
    signal,
    source,
    inspectHost,
    available: probePort,
    normalize: async (definition, workspace, reservations) => {
      const prepared = await compose.prepare({
        project: definition,
        workspace,
        reservations,
        overlay: false,
      });

      return prepared.success ? succeed(prepared.data.model) : prepared;
    },
  });

  const { report } = trace;
  report.sourceRefs = 'local';

  return Create.execute({
    installation,
    project,
    name,
    root,
    services: input.services,
    branches: input.branches,
    profiles: input.profiles,
    expand: action === 'expand',
  });
}
