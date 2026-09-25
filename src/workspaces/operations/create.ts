import { dirname, isAbsolute, join, relative, resolve } from '@std/path';
import { z } from 'zod';
import { fail, type Operation, type OperationResult, succeed } from '@/core/operation.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import type { Project } from '@/projects/schemas.ts';
import { plan, type ComposeModel } from '@/stacks/plan.ts';
import { allocatePorts, namespace } from '@/workspaces/identity.ts';
import { provisionalPorts } from '@/workspaces/provisional.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Installation, Reservation, Workspace } from '@/workspaces/schemas.ts';
import type { SourceMaterializer, WorkspaceHost } from '@/workspaces/contracts.ts';

type CreateInput = {
  installation: Installation;
  project: Project;
  name: string;
  root?: string;
  services?: string[];
  branches?: Record<string, string>;
  profiles?: string[];
  expand?: boolean;
};

type CreateDependencies = {
  state: State;
  trace: Trace;
  source: SourceMaterializer;
  inspectHost: () => Promise<OperationResult<WorkspaceHost>>;
  normalize: (
    project: Project,
    workspace: Workspace,
    reservations: Reservation[],
  ) => Promise<OperationResult<ComposeModel>>;
  available: (port: number, protocol: 'tcp' | 'udp') => Promise<boolean>;
  signal?: AbortSignal;
};

type ReservedWorkspace = {
  workspace: Workspace;
  created: boolean;
};

const MarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: z.string().uuid(),
  workspaceId: z.string().uuid(),
});

function validationError({ name, root }: Pick<CreateInput, 'name' | 'root'>): string | null {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) {
    return 'workspace_name_invalid';
  }

  if (name !== 'default' && !root) {
    return 'workspace_root_invalid';
  }

  if (root && (!isAbsolute(root) || root.includes('\0'))) {
    return 'workspace_root_invalid';
  }

  return null;
}

function samePorts(left: Project, right: Project): boolean {
  return JSON.stringify(left.manifest.ports) === JSON.stringify(right.manifest.ports);
}

function reconciles(primary: Project, loaded: Project): boolean {
  const primaryRepositories = Object.fromEntries(
    Object.entries(primary.manifest.repositories).map(([key, repository]) => [
      key,
      repository.path,
    ]),
  );

  const loadedRepositories = Object.fromEntries(
    Object.entries(loaded.manifest.repositories).map(([key, repository]) => [key, repository.path]),
  );

  return (
    primary.manifest.project.id === loaded.manifest.project.id &&
    samePorts(primary, loaded) &&
    JSON.stringify(primaryRepositories) === JSON.stringify(loadedRepositories)
  );
}

async function validateWorkspaceRoot({
  state,
  installation,
  project,
  name,
  root,
  existingRoots,
  existing,
}: {
  state: State;
  installation: Installation;
  project: Project;
  name: string;
  root: string;
  existingRoots: string[];
  existing: Workspace | undefined;
}): Promise<string | null> {
  const primaryRoot = await canonical(installation.primaryRoot);

  if (name === 'default') {
    return root === primaryRoot ? null : 'workspace_root_invalid';
  }

  if (existing) {
    return root === existing.root ? null : 'workspace_root_invalid';
  }

  try {
    await Deno.lstat(root);

    return 'workspace_root_invalid';
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  const protectedRoots = [
    primaryRoot,
    state.directory,
    ...Object.values(project.manifest.repositories).map((repository) =>
      resolve(project.root, repository.path),
    ),
    ...existingRoots,
  ];

  const overlaps = await Promise.all(
    protectedRoots.map(async (protectedRoot) => {
      const actualProtected = await canonical(protectedRoot);

      return contains(root, actualProtected) || contains(actualProtected, root);
    }),
  );

  return overlaps.some(Boolean) ? 'workspace_root_invalid' : null;
}

async function validateExpansion({
  workspace,
  project,
}: {
  workspace: Workspace;
  project: Project;
}): Promise<string | null> {
  const { root, name, id, installationId, resources } = workspace;

  try {
    if ((await Deno.realPath(root)) !== root || !(await Deno.stat(root)).isDirectory) {
      return 'workspace_root_invalid';
    }

    if (name !== 'default') {
      const markerPath = join(root, '.ace', 'workspace.json');

      const owned = resources.some(
        (resource) =>
          resource.id === markerPath &&
          resource.kind === 'file' &&
          resource.ownership === 'workspace' &&
          resource.state === 'present',
      );

      if (!owned || (await Deno.realPath(markerPath)) !== markerPath) {
        return 'workspace_root_invalid';
      }

      const marker = MarkerSchema.safeParse(JSON.parse(await Deno.readTextFile(markerPath)));

      if (
        !marker.success ||
        marker.data.workspaceId !== id ||
        marker.data.installationId !== installationId
      ) {
        return 'workspace_root_invalid';
      }
    }
  } catch {
    return 'workspace_root_invalid';
  }

  const definitions = [
    project.manifestPath,
    ...[...project.manifest.compose.files, ...project.manifest.compose.environmentFiles].map(
      (file) => resolve(dirname(project.manifestPath), file),
    ),
  ];

  try {
    for (const definition of definitions) {
      const path = resolve(root, relative(project.root, definition));

      if (!contains(root, await Deno.realPath(path)) || !(await Deno.stat(path)).isFile) {
        return 'definition_changed';
      }
    }
  } catch {
    return 'definition_changed';
  }

  return null;
}

function validateBranches({
  branches,
  required,
  existing,
}: {
  branches: Record<string, string>;
  required: string[];
  existing: Workspace | undefined;
}): string | null {
  for (const [key, branch] of Object.entries(branches)) {
    if (!required.includes(key)) {
      return 'branch_unknown';
    }

    if (existing?.repositories[key] && existing.repositories[key].branch !== branch) {
      return 'branch_conflict';
    }
  }

  return null;
}

async function reservationsFor(
  state: State,
  workspaceId: string,
): Promise<OperationResult<Reservation[]>> {
  const registry = await state.read();

  return registry.success
    ? succeed(
        registry.data.reservations.filter((reservation) => reservation.workspaceId === workspaceId),
      )
    : registry;
}

export async function workspaceCreationLockKey(
  installationId: string,
  name: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(`${installationId}:${name}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const token = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');

  return `workspace-${token}`;
}

function initialWorkspace({
  installation,
  project,
  name,
  root,
  services,
  profiles,
}: {
  installation: Installation;
  project: Project;
  name: string;
  root: string;
  services: string[];
  profiles: string[];
}): Workspace {
  const id = crypto.randomUUID();

  return {
    id,
    installationId: installation.id,
    name,
    root,
    composeProject: namespace(project.manifest.project.id, installation.id, name, id),
    selectedServices: services,
    profiles,
    repositories: {},
    definitionHash: project.hash,
    state: 'creating',
    resources: [],
    activeOperationId: null,
    lastOperationId: null,
  };
}

function union(values: string[], additions: string[]): string[] {
  return [...new Set([...values, ...additions])];
}

async function reserveWorkspace({
  state,
  trace,
  installation,
  project,
  workspace,
  host,
  available,
  signal,
}: {
  state: State;
  trace: Trace;
  installation: Installation;
  project: Project;
  workspace: Workspace;
  host: WorkspaceHost;
  available: CreateDependencies['available'];
  signal?: AbortSignal;
}): Promise<OperationResult<ReservedWorkspace>> {
  return state.update<ReservedWorkspace>(
    trace.invocationId,
    async (registry) => {
      const existing = Object.values(registry.workspaces).find(
        (entry) => entry.installationId === installation.id && entry.name === workspace.name,
      );

      if (existing) {
        return succeed({ workspace: existing, created: false });
      }

      const rootError = await validateWorkspaceRoot({
        state,
        installation,
        project,
        name: workspace.name,
        root: workspace.root,
        existingRoots: Object.values(registry.workspaces).map((entry) => entry.root),
        existing: undefined,
      });

      if (rootError || (await canonical(workspace.root)) !== workspace.root) {
        return fail('workspace_root_invalid');
      }

      const reservations = await allocatePorts({
        manifest: project.manifest,
        workspaceId: workspace.id,
        reservations: registry.reservations,
        daemonId: host.daemonId,
        available: (port, protocol) =>
          host.bindings.some((binding) => binding.port === port && binding.protocol === protocol)
            ? Promise.resolve(false)
            : available(port, protocol),
      });

      if (!reservations.success) {
        return reservations;
      }

      Object.assign(registry, {
        workspaces: { ...registry.workspaces, [workspace.id]: workspace },
        reservations: [...registry.reservations, ...reservations.data],
      });

      return succeed({ workspace, created: true });
    },
    signal,
  );
}

async function updateWorkspace(
  state: State,
  operationId: string,
  workspace: Workspace,
  signal?: AbortSignal,
): Promise<OperationResult<Workspace>> {
  return state.update(
    operationId,
    (registry) => {
      if (!registry.workspaces[workspace.id]) {
        return fail('workspace_not_found');
      }

      Object.assign(registry, {
        workspaces: { ...registry.workspaces, [workspace.id]: workspace },
      });

      return succeed(workspace);
    },
    signal,
  );
}

// Failure bookkeeping is mandatory once the workspace is reserved, so it never takes the
// caller's signal; the registry lock deadline still bounds it.
async function failWorkspace(
  state: State,
  operationId: string,
  workspace: Workspace,
): Promise<OperationResult<Workspace>> {
  return updateWorkspace(state, operationId, {
    ...workspace,
    state: 'failed',
    activeOperationId: null,
    lastOperationId: operationId,
  });
}

async function retainedFailure<T>(
  state: State,
  operationId: string,
  workspace: Workspace,
  failure: OperationResult<T>,
): Promise<OperationResult<T>> {
  const saved = await failWorkspace(state, operationId, workspace);

  return saved.success ? failure : saved;
}

function cancelled<T>(result: OperationResult<T>): boolean {
  return !result.success && result.errors.includes('operation_cancelled');
}

async function materializeSources({
  source,
  project,
  workspace,
  repositories,
  branches,
}: {
  source: SourceMaterializer;
  project: Project;
  workspace: Workspace;
  repositories: string[];
  branches: Record<string, string>;
}) {
  return source.materialize({ project, workspace, repositories, branches });
}

function missingRepositories(required: string[], workspace: Workspace): string[] {
  return required.filter((key) => !workspace.repositories[key]);
}

function mergeRepositories(
  existing: Workspace['repositories'],
  additions: Workspace['repositories'],
): Workspace['repositories'] {
  return { ...additions, ...existing };
}

export function createCreate({
  state,
  trace,
  source,
  inspectHost,
  normalize,
  available,
  signal,
}: CreateDependencies): Operation<CreateInput, Workspace> {
  return operation(
    'Workspaces.Create',
    trace,
    async ({
      installation,
      project,
      name,
      root: requestedRoot,
      services,
      branches = {},
      profiles: requestedProfiles,
      expand,
    }) => {
      const error = validationError({ name, root: requestedRoot });

      if (error) {
        return fail(error);
      }

      const host = await inspectHost();

      if (!host.success) {
        return host;
      }

      if (!host.data.local && Object.keys(project.manifest.repositories).length) {
        return fail('remote_workspace_unsupported');
      }

      const lockKey = await workspaceCreationLockKey(installation.id, name);

      return state.lock(
        lockKey,
        trace.invocationId,
        async () => {
          let activeWorkspace: Workspace | null = null;

          try {
            const root = await canonical(
              requestedRoot ?? (name === 'default' ? project.root : name),
            );

            const loaded = await state.read();

            if (!loaded.success) {
              return loaded;
            }

            const existing = Object.values(loaded.data.workspaces).find(
              (workspace) =>
                workspace.installationId === installation.id && workspace.name === name,
            );

            if (existing && !expand && name !== 'default') {
              return fail('workspace_exists');
            }

            if (!existing && expand) {
              return fail('workspace_not_found');
            }

            const rootError = await validateWorkspaceRoot({
              state,
              installation,
              project,
              name,
              root,
              existingRoots: Object.values(loaded.data.workspaces)
                .filter((workspace) => workspace.id !== existing?.id)
                .map((workspace) => workspace.root),
              existing,
            });

            if (rootError) {
              return fail(rootError);
            }

            if (existing && expand) {
              const ownershipError = await validateExpansion({ workspace: existing, project });

              if (ownershipError) {
                return fail(ownershipError);
              }
            }

            if (existing && !expand) {
              if (name === 'default' && existing.state === 'ready') {
                return succeed(existing);
              }

              return fail('workspace_failed');
            }

            const requestedServices = services?.length
              ? services
              : project.manifest.defaults.services;

            const defaultProfiles = requestedProfiles?.length
              ? requestedProfiles
              : project.manifest.compose.profiles;

            const selectedServices = existing
              ? union(existing.selectedServices, services?.length ? services : [])
              : requestedServices;

            const profiles = existing
              ? union(existing.profiles, requestedProfiles?.length ? requestedProfiles : [])
              : defaultProfiles;

            const workspace = {
              ...(existing ??
                initialWorkspace({
                  installation,
                  project,
                  name,
                  root,
                  services: selectedServices,
                  profiles,
                })),
              state: 'creating' as const,
              activeOperationId: trace.invocationId,
            };

            const effectiveWorkspace = { ...workspace, selectedServices, profiles };

            const primaryModel = await normalize(
              project,
              effectiveWorkspace,
              provisionalPorts(project, effectiveWorkspace),
            );

            if (!primaryModel.success) {
              return primaryModel;
            }

            const primaryPlan = plan(project.manifest, primaryModel.data, selectedServices);

            if (!primaryPlan.success) {
              return primaryPlan;
            }

            const branchError = validateBranches({
              branches,
              required: primaryPlan.data.repositories,
              existing,
            });

            if (branchError) {
              return fail(branchError);
            }

            const reserved = existing
              ? succeed({ workspace, created: false })
              : await reserveWorkspace({
                  state,
                  trace,
                  installation,
                  project,
                  workspace,
                  host: host.data,
                  available,
                  signal,
                });

            if (!reserved.success) {
              return reserved;
            }

            const reservedWorkspace = {
              ...reserved.data.workspace,
              selectedServices,
              profiles,
            };

            if (existing) {
              const marked = await updateWorkspace(
                state,
                trace.invocationId,
                reservedWorkspace,
                signal,
              );

              if (!marked.success) {
                return marked;
              }
            }

            activeWorkspace = reservedWorkspace;

            const reservations = await reservationsFor(state, reservedWorkspace.id);

            if (!reservations.success) {
              return reservations;
            }

            const reservedModel = await normalize(project, reservedWorkspace, reservations.data);

            if (!reservedModel.success) {
              return retainedFailure(
                state,
                trace.invocationId,
                reserved.data.workspace,
                reservedModel,
              );
            }

            const reservedPlan = plan(project.manifest, reservedModel.data, selectedServices);

            if (!reservedPlan.success) {
              return retainedFailure(
                state,
                trace.invocationId,
                reserved.data.workspace,
                reservedPlan,
              );
            }

            await state.journal(
              trace.invocationId,
              'source_materialize',
              reserved.data.workspace.root,
              'intended',
              [],
              signal,
            );

            const materialized = await materializeSources({
              source,
              project,
              workspace: reserved.data.workspace,
              repositories: missingRepositories(
                reservedPlan.data.repositories,
                reserved.data.workspace,
              ),
              branches,
            });

            if (!materialized.success) {
              const retained = 'retained' in materialized ? materialized.retained : undefined;
              activeWorkspace = {
                ...reservedWorkspace,
                repositories: mergeRepositories(
                  reservedWorkspace.repositories,
                  retained?.repositories ?? {},
                ),
                resources: unionResources(reservedWorkspace.resources, retained?.resources ?? []),
              };

              await state.journal(
                trace.invocationId,
                'source_materialize',
                reserved.data.workspace.root,
                'failed',
                materialized.errors,
                signal,
              );

              return retainedFailure(
                state,
                trace.invocationId,
                activeWorkspace,
                fail(...materialized.errors),
              );
            }

            let persisted = {
              ...reserved.data.workspace,
              repositories: mergeRepositories(
                reserved.data.workspace.repositories,
                materialized.data.repositories,
              ),
              resources: unionResources(
                reserved.data.workspace.resources,
                materialized.data.resources,
              ),
            };
            activeWorkspace = persisted;
            const recorded = await updateWorkspace(state, trace.invocationId, persisted, signal);

            if (cancelled(recorded)) {
              return retainedFailure(state, trace.invocationId, persisted, recorded);
            }

            if (!recorded.success) {
              return recorded;
            }

            await state.journal(
              trace.invocationId,
              'source_materialize',
              persisted.root,
              'completed',
              [],
              signal,
            );

            let resolvedProject = materialized.data.project;

            if (!reconciles(project, resolvedProject)) {
              return retainedFailure(
                state,
                trace.invocationId,
                persisted,
                fail('definition_changed'),
              );
            }

            const workspaceModel = await normalize(resolvedProject, persisted, reservations.data);

            if (!workspaceModel.success) {
              return retainedFailure(state, trace.invocationId, persisted, workspaceModel);
            }

            const workspacePlan = plan(
              resolvedProject.manifest,
              workspaceModel.data,
              selectedServices,
            );

            if (!workspacePlan.success) {
              return retainedFailure(state, trace.invocationId, persisted, workspacePlan);
            }

            const additional = missingRepositories(workspacePlan.data.repositories, persisted);

            if (additional.length) {
              const primaryDefinitionProject = {
                ...resolvedProject,
                root: project.root,
                manifestPath: project.manifestPath,
              };

              await state.journal(
                trace.invocationId,
                'source_materialize',
                persisted.root,
                'intended',
                [],
                signal,
              );

              const expanded = await materializeSources({
                source,
                project: primaryDefinitionProject,
                workspace: persisted,
                repositories: additional,
                branches,
              });

              if (!expanded.success) {
                const retained = 'retained' in expanded ? expanded.retained : undefined;
                activeWorkspace = {
                  ...persisted,
                  repositories: mergeRepositories(
                    persisted.repositories,
                    retained?.repositories ?? {},
                  ),
                  resources: unionResources(persisted.resources, retained?.resources ?? []),
                };

                await state.journal(
                  trace.invocationId,
                  'source_materialize',
                  persisted.root,
                  'failed',
                  expanded.errors,
                  signal,
                );

                return retainedFailure(
                  state,
                  trace.invocationId,
                  activeWorkspace,
                  fail(...expanded.errors),
                );
              }

              persisted = {
                ...persisted,
                repositories: mergeRepositories(persisted.repositories, expanded.data.repositories),
                resources: unionResources(persisted.resources, expanded.data.resources),
              };

              activeWorkspace = persisted;

              const recordedExpansion = await updateWorkspace(
                state,
                trace.invocationId,
                persisted,
                signal,
              );

              if (cancelled(recordedExpansion)) {
                return retainedFailure(state, trace.invocationId, persisted, recordedExpansion);
              }

              if (!recordedExpansion.success) {
                return recordedExpansion;
              }

              await state.journal(
                trace.invocationId,
                'source_materialize',
                persisted.root,
                'completed',
                [],
                signal,
              );

              const expandedModel = await normalize(
                expanded.data.project,
                persisted,
                reservations.data,
              );

              if (!reconciles(project, expanded.data.project)) {
                return retainedFailure(
                  state,
                  trace.invocationId,
                  persisted,
                  fail('definition_changed'),
                );
              }

              if (!expandedModel.success) {
                return retainedFailure(state, trace.invocationId, persisted, expandedModel);
              }

              const secondPlan = plan(
                expanded.data.project.manifest,
                expandedModel.data,
                selectedServices,
              );

              if (
                !secondPlan.success ||
                missingRepositories(secondPlan.data.repositories, persisted).length
              ) {
                return retainedFailure(
                  state,
                  trace.invocationId,
                  persisted,
                  fail('definition_changed'),
                );
              }

              resolvedProject = expanded.data.project;
            }

            const completed = {
              ...persisted,
              selectedServices,
              profiles,
              definitionHash: resolvedProject.hash,
              state: 'ready' as const,
              activeOperationId: null,
              lastOperationId: trace.invocationId,
            };

            const saved = await updateWorkspace(state, trace.invocationId, completed, signal);

            return cancelled(saved)
              ? retainedFailure(state, trace.invocationId, persisted, saved)
              : saved;
          } catch (caughtError) {
            const failure =
              caughtError instanceof DOMException && caughtError.name === 'AbortError'
                ? fail('operation_cancelled')
                : fail('internal_error');

            return activeWorkspace
              ? retainedFailure(state, trace.invocationId, activeWorkspace, failure)
              : failure;
          }
        },
        signal,
      );
    },
  );
}

function unionResources(
  existing: Workspace['resources'],
  additions: Workspace['resources'],
): Workspace['resources'] {
  const owned = new Set(existing.map((resource) => resource.id));

  return [...existing, ...additions.filter((resource) => !owned.has(resource.id))];
}
