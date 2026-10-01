import { dirname, join, resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { createState, type State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { createRegister } from '@/projects/operations/register.ts';
import { createSetup } from '@/projects/operations/setup.ts';
import { resolveContext } from '@/projects/resolve.ts';
import type { Project } from '@/projects/schemas.ts';
import { createUp as createStackUp } from '@/stacks/operations/up.ts';
import type { Installation, Workspace } from '@/workspaces/schemas.ts';
import { createSourceMaterializer } from '@/workspaces/materialize.ts';
import { createCreate } from '@/workspaces/operations/create.ts';
import { createHostInspector } from '@/infrastructure/workspace-host.ts';
import { probePort } from '@/workspaces/identity.ts';
import type { Arguments } from './arguments.ts';

type UpResult = {
  registered: boolean;
  setupCompleted: boolean;
  created: boolean;
  workspaceName: string | null;
  installationId: string | null;
  projectId: string | null;
  stackResult: { success: boolean; errors?: string[] };
};

type UpDependencies = {
  input: Arguments;
  cwd: string;
  environment: Record<string, never>;
  stateDirectory: string;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

/**
 * Build the set of creation-only options that would mutate a workspace's
 * saved source/service selection.  These are only meaningful when creating
 * a brand-new workspace; on an existing one they must be rejected.
 */
function hasCreationOnlyOptions(input: Arguments): boolean {
  return (
    input.root !== undefined ||
    input.services.length > 0 ||
    Object.keys(input.branches).length > 0 ||
    input.profiles.length > 0
  );
}

export async function runUp({
  input,
  cwd,
  stateDirectory,
  trace,
  runner,
  signal,
}: UpDependencies): Promise<OperationResult<UpResult>> {
  const workspaceName = input.workspace;

  const state = createState(stateDirectory);

  if (!workspaceName) {
    return runPlainUp({ input, cwd, stateDirectory, state, trace, runner, signal });
  }

  // Resolve context for the explicit -w workspace.
  const resolved = await resolveContext({
    state,
    cwd,
    workspaceSelection: workspaceName,
  });

  if (!resolved.success) {
    // When -w is explicitly provided but the workspace doesn't exist yet,
    // fall through to creation (don't treat as a hard failure).
    const isWorkspaceNotFound = (resolved.errors ?? []).includes('workspace_not_found');

    if (isWorkspaceNotFound && workspaceName) {
      // Explicit -w with non-existent workspace: fall through to creation.
      // Resolve project/installation only (skip workspace selection).
      const projectResolved = await resolveContext({
        state,
        cwd,
        workspaceSelection: undefined, // Don't try to find a named workspace.
      });

      if (!projectResolved.success) {
        return projectResolved;
      }

      const { installation, project: existingProject } = projectResolved.data;

      // Create the workspace (only when -w is explicit).
      const createResult = await autoCreateWorkspace({
        input,
        installation,
        project: existingProject,
        state,
        trace,
        runner,
        signal,
        cwd,
      });

      // CORRECTION 2: Propagate create failures to top-level.
      if (!createResult.success) {
        return fail(...(createResult.errors ?? ['workspace_creation_failed']));
      }

      const createdWorkspace = createResult.data;

      // Start the stack.
      const stackResult = await startStack({
        installation,
        project: existingProject,
        workspace: createdWorkspace,
        stateDirectory,
        trace,
        runner,
        services: input.services, // CORRECTION 4: Pass positional services.
        signal,
      });

      // CORRECTION 2: Propagate stack failures to top-level.
      if (!stackResult.success) {
        return fail(...(stackResult.errors ?? ['stack_failed']));
      }

      return succeed({
        registered: false,
        setupCompleted: false,
        created: true,
        workspaceName: workspaceName ?? null,
        installationId: installation.id,
        projectId: existingProject.manifest.project.id,
        stackResult,
      });
    }

    const isRegistrationPath =
      (resolved.errors ?? []).includes('project_required') ||
      (resolved.errors ?? []).includes('project_not_registered');

    if (!isRegistrationPath) {
      // Do NOT convert permission/state/manifest-load errors into registration.
      return resolved;
    }

    // Auto-discover/register nearest ace.yaml when no workspace or project context resolved from the cwd.
    const discovery = await discoverNearestManifest(cwd);

    if (!discovery.success) {
      return discovery;
    }

    // Auto-register the discovered manifest.
    const registerResult = await autoRegister({ state, trace, signal }, discovery.data);

    if (!registerResult.success) {
      return registerResult;
    }

    // Reload state after registration.
    const reloaded = await resolveContext({
      state,
      cwd,
      workspaceSelection: undefined,
    });

    if (!reloaded.success) {
      return reloaded;
    }

    const { installation, project: registeredProject } = reloaded.data;

    // Step 2: Setup (clone repos, copy env files) if not already done.
    const setupResult = await autoSetup(
      { state, trace, runner, signal },
      {
        installation,
        project: registeredProject,
      },
    );

    const setupCompleted = setupResult.success;

    // CORRECTION 2: Propagate setup failures to top-level.
    // Never return success:true with a nested failure. Stop immediately after failed setup.
    if (!setupResult.success) {
      return fail(...(setupResult.errors ?? ['setup_failed']));
    }

    // Step 3: Create the workspace (or fail if it already exists with incompatible state).
    const createResult = await autoCreateWorkspace({
      input,
      installation,
      project: registeredProject,
      state,
      trace,
      runner,
      signal,
      cwd,
    });

    // CORRECTION 2 (continued): Propagate create failures to top-level.
    if (!createResult.success) {
      return fail(...(createResult.errors ?? ['workspace_creation_failed']));
    }

    const createdWorkspace = createResult.data;

    // Step 4: Start the stack.
    const stackResult = await startStack({
      installation,
      project: registeredProject,
      workspace: createdWorkspace,
      stateDirectory,
      trace,
      runner,
      services: input.services, // CORRECTION 4: Pass positional services.
      signal,
    });

    // CORRECTION 2 (continued): Propagate stack failures to top-level.
    if (!stackResult.success) {
      return fail(...(stackResult.errors ?? ['stack_failed']));
    }

    return succeed({
      registered: true,
      setupCompleted,
      created: true,
      workspaceName: workspaceName ?? null,
      installationId: installation.id,
      projectId: registeredProject.manifest.project.id,
      stackResult,
    });
  }

  // We have an existing context. Check if the workspace exists and is usable.

  let installation: Installation;
  let existingProject: Project;

  if (resolved.success) {
    ({ installation, project: existingProject } = resolved.data);
  } else {
    // -w was provided but workspace doesn't exist yet. Resolve project/installation only.
    const projectResolved = await resolveContext({
      state,
      cwd,
      workspaceSelection: undefined, // Don't try to find a named workspace.
    });

    if (!projectResolved.success) {
      return projectResolved;
    }

    ({ installation, project: existingProject } = projectResolved.data);
  }

  // CORRECTION 3: Resolve an existing workspace by the explicit -w name within
  // the selected installation. Non-default workspaces must start on repeated
  // ace up -w name; never fall through to create and workspace_exists.

  const loaded2 = await state.read();

  const namedWorkspace = loaded2.success
    ? ((Object.values(loaded2.data.workspaces).find(
        (ws: { installationId?: string; name?: string }) =>
          ws.installationId === installation.id && ws.name === workspaceName,
      ) as Workspace | undefined) ?? null)
    : null;

  if (namedWorkspace) {
    // The workspace exists in this installation — start it, do NOT create.
    // Reject branch/root/profiles on existing workspace; positional services are
    // runtime-only and do not affect the saved selection.  Match the plain-path
    // pattern (runPlainUp line 427) which clears services before the check.
    if (hasCreationOnlyOptions({ ...input, services: [] })) {
      return fail(
        'arguments_invalid',
        'creation options (branch, root, profiles) are not allowed on an existing workspace; use them only when creating a new one.',
      );
    }

    const stackResult = await startStack({
      installation,
      project: existingProject,
      workspace: namedWorkspace,
      stateDirectory,
      trace,
      runner,
      services: input.services, // CORRECTION 4: Pass positional services to stack up.
      signal,
    });

    // CORRECTION 2: Propagate stack failure to top-level.
    if (!stackResult.success) {
      return fail(...(stackResult.errors ?? ['stack_failed']));
    }

    return succeed({
      registered: false,
      setupCompleted: false,
      created: false,
      workspaceName: workspaceName ?? null,
      installationId: installation.id,
      projectId: existingProject.manifest.project.id,
      stackResult,
    });
  }

  // The workspace doesn't exist in this project. Create it (only when -w is explicit).
  const createResult = await autoCreateWorkspace({
    input,
    installation,
    project: existingProject,
    state,
    trace,
    runner,
    signal,
    cwd,
  });

  // CORRECTION 2: Propagate create failures to top-level.
  if (!createResult.success) {
    return fail(...(createResult.errors ?? ['workspace_creation_failed']));
  }

  const createdWorkspace = createResult.data;

  // Start the stack.
  const stackResult = await startStack({
    installation,
    project: existingProject,
    workspace: createdWorkspace,
    stateDirectory,
    trace,
    runner,
    services: input.services, // CORRECTION 4: Pass positional services.
    signal,
  });

  // CORRECTION 2: Propagate stack failures to top-level.
  if (!stackResult.success) {
    return fail(...(stackResult.errors ?? ['stack_failed']));
  }

  return succeed({
    registered: false,
    setupCompleted: false,
    created: true,
    workspaceName: workspaceName ?? null,
    installationId: installation.id,
    projectId: existingProject.manifest.project.id,
    stackResult,
  });
}

/**
 * Plain `ace up` (no -w): register the checkout if needed, then start the workspace the cwd
 * selects. Outside any workspace that is the special `default` one, rooted at the primary
 * checkout and provisioned here when missing; it never gets a worktree or a copy of the source.
 */
async function runPlainUp({
  input,
  cwd,
  stateDirectory,
  state,
  trace,
  runner,
  signal,
}: {
  input: Arguments;
  cwd: string;
  stateDirectory: string;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
}): Promise<OperationResult<UpResult>> {
  if (input.root !== undefined) {
    return fail(
      'arguments_invalid',
      'the default workspace lives in the primary checkout; --root only applies with -w.',
    );
  }

  let registered = false;
  let resolved = await resolveContext({ state, cwd, workspaceSelection: undefined });

  if (!resolved.success && resolved.errors.includes('project_not_registered')) {
    const discovery = await discoverNearestManifest(cwd);

    if (!discovery.success) {
      return discovery;
    }

    const registration = await autoRegister({ state, trace, signal }, discovery.data);

    if (!registration.success) {
      return registration;
    }

    registered = true;
    resolved = await resolveContext({ state, cwd, workspaceSelection: undefined });
  }

  if (!resolved.success) {
    // project_required, permission_required, state_invalid and manifest errors are not
    // registration problems; surface them untouched.
    return resolved;
  }

  const { installation, project, workspace } = resolved.data;

  // A workspace selected by the cwd (marker, workspace root or the registered default) is
  // started as it is. A default that never finished creation goes back through create, which
  // reports it instead of starting it.
  const reusable = workspace && (workspace.name !== 'default' || workspace.state === 'ready');
  let setupCompleted = false;
  let target = reusable ? workspace : null;

  if (target && hasCreationOnlyOptions({ ...input, services: [] })) {
    return fail(
      'arguments_invalid',
      'creation options (branch, profiles) are not allowed on an existing workspace; use them only when creating a new one.',
    );
  }

  if (!target) {
    const setup = await autoSetup({ state, trace, runner, signal }, { installation, project });

    if (!setup.success) {
      return fail(...setup.errors);
    }

    setupCompleted = true;

    // Create is idempotent for `default`; its root is always the primary checkout, whatever
    // subdirectory the command ran from. Positional services select roots for this run only;
    // the saved selection stays the manifest default.
    const created = await autoCreateWorkspace({
      input: { ...input, workspace: 'default', root: installation.primaryRoot, services: [] },
      installation,
      project,
      state,
      trace,
      runner,
      signal,
      cwd,
    });

    if (!created.success) {
      return fail(...created.errors);
    }

    target = created.data;
  }

  const stackResult = await startStack({
    installation,
    project,
    workspace: target,
    stateDirectory,
    trace,
    runner,
    services: input.services,
    signal,
  });

  if (!stackResult.success) {
    return fail(...(stackResult.errors ?? ['stack_failed']));
  }

  return succeed({
    registered,
    setupCompleted,
    created: !reusable,
    workspaceName: target.name,
    installationId: installation.id,
    projectId: project.manifest.project.id,
    stackResult,
  });
}

async function discoverNearestManifest(cwd: string): Promise<OperationResult<string>> {
  let directory = cwd;

  while (directory) {
    try {
      const candidate = join(directory, 'ace.yaml');
      await Deno.stat(candidate);

      return succeed(await canonicalPath(candidate));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return fail('project_required');
    }

    directory = parent;
  }

  return fail('project_required');
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    // If the file exists but can't be resolved (e.g. symlink chain issue), return as-is.
    const resolved = resolve(path);

    return resolved;
  }
}

async function autoRegister(
  { state, trace, signal }: { state: State; trace: Trace; signal?: AbortSignal },
  manifestPath: string,
): Promise<OperationResult<{ installationId: string; projectId: string }>> {
  const register = createRegister({ state, trace, signal });

  const result = await register.execute({ manifestPath });

  if (!result.success) {
    return fail('project_not_registered');
  }

  // Reload state to get the installation.
  const loaded = await state.read();

  if (!loaded.success) {
    return loaded;
  }

  const installation = Object.values(loaded.data.installations).find(
    (entry) => entry.primaryManifest === manifestPath,
  );

  if (!installation) {
    return fail('project_not_registered');
  }

  return succeed({
    installationId: installation.id,
    projectId: installation.projectId,
  });
}

async function autoSetup(
  {
    state,
    trace,
    runner,
    signal,
  }: { state: State; trace: Trace; runner: ProcessRunner; signal: AbortSignal },
  { project }: { installation: Installation; project: Project },
): Promise<OperationResult<{ plan: unknown; cloned: string[]; environmentFiles: string[] }>> {
  const setup = createSetup({ state, trace, runner, signal });

  return setup.execute({ project, offline: false });
}

async function autoCreateWorkspace({
  input,
  installation,
  project,
  state,
  trace,
  runner,
  signal,
  cwd,
}: {
  input: Arguments;
  installation: Installation;
  project: Project;
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
  cwd: string;
}): Promise<OperationResult<Workspace>> {
  const name = input.workspace!;

  // Check if workspace already exists.
  const loaded = await state.read();

  if (!loaded.success) {
    return loaded;
  }

  const existing = Object.values(loaded.data.workspaces).find(
    (entry) => entry.installationId === installation.id && entry.name === name,
  );

  if (existing) {
    // If it exists but is in a failed state, return the failure.
    if (existing.state === 'failed') {
      return fail('workspace_failed');
    }

    // Check for branch conflicts even when the workspace exists.
    const requiredRepos = Object.keys(project.manifest.repositories);

    for (const [key, branch] of Object.entries(input.branches)) {
      if (!requiredRepos.includes(key)) {
        return fail('branch_unknown');
      }

      if (existing.repositories[key] && existing.repositories[key].branch !== branch) {
        return fail('branch_conflict');
      }
    }

    // If it exists and is ready, we shouldn't be creating it — that's handled by the caller.
    return fail('workspace_exists');
  }

  // Validate branches against what the workspace would need.
  const configuredRoot =
    project.manifest.workspaces.root ?? `../${installation.projectId}-workspaces`;

  const root = input.root
    ? resolve(cwd, input.root)
    : resolve(dirname(installation.primaryManifest), configuredRoot, name);

  // Use the same infrastructure as `workspace create`.
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });
  const source = createSourceMaterializer({ state, trace, runner, signal });
  const inspectHost = createHostInspector(createDocker({ runner, signal }));

  const Create = createCreate({
    state,
    trace,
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

  // Create.execute() acquires the workspace creation lock internally; no outer lock needed.
  return Create.execute({
    installation,
    project,
    name,
    root,
    services: input.services,
    branches: input.branches,
    profiles: input.profiles,
  });
}

async function startStack({
  project,
  workspace,
  stateDirectory,
  trace,
  runner,
  services,
  signal,
}: {
  installation: Installation;
  project: Project;
  workspace: Workspace | null;
  stateDirectory: string;
  trace: Trace;
  runner: ProcessRunner;
  services: string[];
  signal: AbortSignal;
}): Promise<{ success: boolean; errors?: string[] }> {
  const compose = createCompose({ runner, signal, stateDirectory, trace });
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  const stackOperation = createStackUp({
    state: createState(stateDirectory),
    compose,
    docker,
    inspection,
    cleanupDocker: createDocker({ runner, signal: new AbortController().signal }),
    trace,
    signal,
  });

  const result = await stackOperation.execute({
    project,
    workspace,
    services, // CORRECTION 4: Pass requested positional services.
  });

  if (result.success) {
    return { success: true };
  }

  // CORRECTION 1: Propagate OperationResult failures (not just thrown exceptions).
  return { success: false, errors: result.errors };
}
