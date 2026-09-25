import { dirname, join, relative, resolve } from '@std/path';
import { z } from 'zod';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import type { State } from '@/infrastructure/state.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import type { Installation, Registry, Workspace } from '@/workspaces/schemas.ts';

type SelectionEnvironment = {
  ACE_PROJECT?: string;
  ACE_WORKSPACE?: string;
};

type ResolveContextInput = {
  state: State;
  cwd: string;
  projectSelection?: string;
  workspaceSelection?: string;
  environment?: SelectionEnvironment;
};

type ResolvedContext = {
  installation: Installation;
  project: Project;
  workspace: Workspace | null;
};

const MarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: z.string().uuid(),
  workspaceId: z.string().uuid(),
});

type Marker = z.infer<typeof MarkerSchema>;

function uniqueInstallations(installations: Installation[]): Installation[] {
  return [
    ...new Map(installations.map((installation) => [installation.id, installation])).values(),
  ];
}

function chooseDeepest<T extends { root: string }>(entries: T[], cwd: string): T | null {
  const matching = entries.filter((entry) => contains(entry.root, cwd));
  const longest = Math.max(...matching.map((entry) => entry.root.length), 0);
  const deepest = matching.filter((entry) => entry.root.length === longest);

  return deepest.length === 1 ? deepest[0] : null;
}

async function selectionPath(selection: string, cwd: string): Promise<string> {
  return canonical(resolve(cwd, selection));
}

async function selectExplicitInstallation({
  installations,
  selection,
  cwd,
}: {
  installations: Installation[];
  selection: string;
  cwd: string;
}): Promise<OperationResult<Installation>> {
  const path = await selectionPath(selection, cwd);

  const matching = uniqueInstallations(
    installations.filter(
      (installation) =>
        installation.id === selection ||
        installation.projectId === selection ||
        installation.primaryManifest === path,
    ),
  );

  if (matching.length > 1) {
    return fail('project_ambiguous');
  }

  if (matching.length === 1) {
    return succeed(matching[0]);
  }

  if (path.endsWith('ace.yaml')) {
    return fail('project_not_registered');
  }

  return fail('project_not_found');
}

async function readMarker(path: string): Promise<Marker | null> {
  let contents: string;

  try {
    contents = await Deno.readTextFile(join(path, '.ace', 'workspace.json'));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }

    return null;
  }

  try {
    const marker = MarkerSchema.safeParse(JSON.parse(contents));

    // Invalid markers never select a workspace; trusted registry containment can still resolve one.
    return marker.success ? marker.data : null;
  } catch {
    return null;
  }
}

async function discoverMarker({
  registry,
  cwd,
}: {
  registry: Registry;
  cwd: string;
}): Promise<Workspace | null> {
  let directory = cwd;

  while (directory) {
    const marker = await readMarker(directory);
    const workspace = marker ? registry.workspaces[marker.workspaceId] : undefined;

    if (marker && workspace && workspace.installationId === marker.installationId) {
      const root = await canonical(workspace.root);

      if (root === directory && contains(root, cwd)) {
        return workspace;
      }
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return null;
    }

    directory = parent;
  }

  return null;
}

async function discoverWorkspace({
  registry,
  cwd,
}: {
  registry: Registry;
  cwd: string;
}): Promise<Workspace | null> {
  const candidates = await Promise.all(
    Object.values(registry.workspaces).map(async (workspace) => ({
      workspace,
      root: await canonical(workspace.root),
    })),
  );

  const discovered = chooseDeepest(candidates, cwd);

  return discovered?.workspace ?? null;
}

async function discoverManifest(cwd: string): Promise<string | null> {
  let directory = cwd;

  while (directory) {
    try {
      const candidate = join(directory, 'ace.yaml');
      await Deno.stat(candidate);

      return await canonical(candidate);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    const parent = dirname(directory);

    if (parent === directory) {
      return null;
    }

    directory = parent;
  }

  return null;
}

async function selectDiscoveredInstallation({
  registry,
  cwd,
}: {
  registry: Registry;
  cwd: string;
}): Promise<OperationResult<Installation>> {
  const markerWorkspace = await discoverMarker({ registry, cwd });

  if (markerWorkspace) {
    const installation = registry.installations[markerWorkspace.installationId];

    if (installation) {
      return succeed(installation);
    }
  }

  const registeredWorkspace = await discoverWorkspace({ registry, cwd });

  if (registeredWorkspace) {
    const installation = registry.installations[registeredWorkspace.installationId];

    if (installation) {
      return succeed(installation);
    }
  }

  const manifestPath = await discoverManifest(cwd);

  if (manifestPath) {
    const installation = Object.values(registry.installations).find(
      (entry) => entry.primaryManifest === manifestPath,
    );

    return installation ? succeed(installation) : fail('project_not_registered');
  }

  const installation = chooseDeepest(
    Object.values(registry.installations).map((entry) => ({ ...entry, root: entry.primaryRoot })),
    cwd,
  );

  if (!installation) {
    return fail('project_required');
  }

  return succeed(registry.installations[installation.id]);
}

async function selectInstallation({
  registry,
  cwd,
  selection,
}: {
  registry: Registry;
  cwd: string;
  selection?: string;
}): Promise<OperationResult<Installation>> {
  if (selection) {
    return selectExplicitInstallation({
      installations: Object.values(registry.installations),
      selection,
      cwd,
    });
  }

  return selectDiscoveredInstallation({ registry, cwd });
}

function selectWorkspace({
  registry,
  installation,
  cwd,
  selection,
}: {
  registry: Registry;
  installation: Installation;
  cwd: string;
  selection?: string;
}): OperationResult<Workspace | null> {
  const workspaces = Object.values(registry.workspaces).filter(
    (workspace) => workspace.installationId === installation.id,
  );

  if (selection) {
    const workspace = workspaces.find(
      (entry) => entry.name === selection || entry.id === selection,
    );

    if (workspace) {
      return succeed(workspace);
    }

    return selection === 'default' ? succeed(null) : fail('workspace_not_found');
  }

  const workspace = chooseDeepest(workspaces, cwd);

  if (workspace) {
    return succeed(workspace);
  }

  return succeed(workspaces.find((entry) => entry.name === 'default') ?? null);
}

function manifestPathForWorkspace({
  installation,
  workspace,
}: {
  installation: Installation;
  workspace: Workspace | null;
}): string {
  if (!workspace || workspace.name === 'default') {
    return installation.primaryManifest;
  }

  return resolve(workspace.root, relative(installation.primaryRoot, installation.primaryManifest));
}

function boundaryFailure(error: unknown): OperationResult<ResolvedContext> {
  return fail(
    error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
      ? 'permission_required'
      : 'state_invalid',
  );
}

export async function resolveContext({
  state,
  cwd,
  projectSelection,
  workspaceSelection,
  environment = {},
}: ResolveContextInput): Promise<OperationResult<ResolvedContext>> {
  try {
    const loaded = await state.read();

    if (!loaded.success) {
      return loaded;
    }

    const canonicalCwd = await canonical(cwd);

    const installationResult = await selectInstallation({
      registry: loaded.data,
      cwd: canonicalCwd,
      selection: projectSelection ?? environment.ACE_PROJECT,
    });

    if (!installationResult.success) {
      return installationResult;
    }

    const workspace = selectWorkspace({
      registry: loaded.data,
      installation: installationResult.data,
      cwd: canonicalCwd,
      selection: workspaceSelection ?? environment.ACE_WORKSPACE,
    });

    if (!workspace.success) {
      return workspace;
    }

    const manifestPath = manifestPathForWorkspace({
      installation: installationResult.data,
      workspace: workspace.data,
    });

    const project = await loadProject(manifestPath);

    if (!project.success) {
      return project;
    }

    return succeed({
      installation: installationResult.data,
      project: project.data,
      workspace: workspace.data,
    });
  } catch (error) {
    return boundaryFailure(error);
  }
}
