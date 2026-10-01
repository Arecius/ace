import { join } from '@std/path';
import { z } from 'zod';
import { fail, type Operation, type OperationResult, succeed } from '@/core/operation.ts';
import { createDocker, createDockerInspection, type Inspection } from '@/infrastructure/docker.ts';
import { contains } from '@/infrastructure/paths.ts';
import { hostEnvironment, processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { labels, owns } from '@/workspaces/identity.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import type { Installation, Resource, Workspace } from '@/workspaces/schemas.ts';

type RemoveInput = {
  installation: Installation;
  project: Project;
  name: string;
  deleteData: boolean;
  discardSource: boolean;
};

type Removed = { kind: Resource['kind']; id: string };

type RemoveOutput = {
  workspaceId: string;
  removed: Removed[];
  preservedBranches: string[];
};

type DockerKind = 'container' | 'network' | 'volume';

type DockerTarget = { kind: DockerKind; id: string; persistent: boolean; running: boolean };

const dockerKinds: DockerKind[] = ['container', 'network', 'volume'];

const activeStatuses = ['running', 'restarting', 'paused', 'removing'];

const MarkerSchema = z.strictObject({
  schemaVersion: z.literal(1),
  installationId: z.string(),
  workspaceId: z.string(),
});

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

async function isEmptyDirectory(path: string): Promise<boolean> {
  const first = await Deno.readDir(path)[Symbol.asyncIterator]().next();

  return first.done === true;
}

function inspectedLabels(inspection: Inspection): Record<string, string> {
  return inspection.Config?.Labels ?? inspection.Labels ?? {};
}

// Volumes are addressed by name; containers and networks by their full inspected ID.
function inspectedId(kind: DockerKind, inspection: Inspection): string {
  return (kind === 'volume' ? inspection.Name : inspection.Id) ?? '';
}

function isPersistent(project: Project, inspection: Inspection, recorded?: Resource): boolean {
  if (recorded) {
    return recorded.persistent;
  }

  const key = inspectedLabels(inspection)['com.docker.compose.volume'];

  // An undeclared or unlabelled volume is treated as data.
  return project.manifest.resources.volumes[key ?? '']?.persistent ?? true;
}

function isOwned(resource: Resource): boolean {
  return resource.ownership === 'workspace' && resource.state !== 'removed';
}

// Deepest paths first, so recorded files go before the directories that hold them.
function byDepth(left: Resource, right: Resource): number {
  return right.id.split('/').length - left.id.split('/').length;
}

export function createRemove({
  state,
  trace,
  runner,
  signal,
}: {
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
}): Operation<RemoveInput, RemoveOutput> {
  const operationId = trace.invocationId;
  const { report } = trace;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  async function git(cwd: string, argv: string[]) {
    return runner.run({
      executable: 'git',
      argv,
      cwd,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal,
    });
  }

  async function validateOwnership(
    installation: Installation,
    workspace: Workspace,
  ): Promise<string | null> {
    const primaryRoots = [
      installation.primaryRoot,
      ...Object.values(workspace.repositories).map((repository) => repository.primaryPath),
    ];

    if (
      primaryRoots.some((root) => contains(root, workspace.root) || contains(workspace.root, root))
    ) {
      return 'workspace_root_invalid';
    }

    const worktrees = workspace.resources.filter(
      (resource) => resource.kind === 'worktree' && isOwned(resource),
    );

    if (
      worktrees.some(
        (worktree) =>
          !Object.values(workspace.repositories).some(
            (repository) => repository.workspacePath === worktree.id,
          ),
      )
    ) {
      return 'resource_ownership_unknown';
    }

    // A stale or forged marker must not redirect the deletion to another workspace.
    const markerPath = join(workspace.root, '.ace', 'workspace.json');

    if (!(await exists(markerPath))) {
      return null;
    }

    try {
      const marker = MarkerSchema.safeParse(JSON.parse(await Deno.readTextFile(markerPath)));

      return marker.success &&
        marker.data.workspaceId === workspace.id &&
        marker.data.installationId === workspace.installationId
        ? null
        : 'resource_ownership_unknown';
    } catch {
      return 'resource_ownership_unknown';
    }
  }

  // Label listing finds this workspace's objects; recorded residuals from an earlier attempt are
  // re-inspected by exact ID. Only objects whose full ownership labels match are targets.
  async function inventory(
    project: Project,
    workspace: Workspace,
  ): Promise<OperationResult<DockerTarget[]>> {
    const expected = labels(project.manifest.project.id, workspace);
    const targets: DockerTarget[] = [];

    for (const kind of dockerKinds) {
      const listed = await inspection.listByLabel(kind, `dev.ace.workspace=${workspace.id}`);

      if (!listed.success) {
        return listed;
      }

      const recorded = workspace.resources.filter(
        (resource) => resource.kind === kind && isOwned(resource),
      );

      const inspected = [...listed.data];

      for (const resource of recorded) {
        const found = await docker.inspect(kind, resource.id);

        if (!found.success) {
          return found;
        }

        if (found.data && !owns(inspectedLabels(found.data), expected)) {
          return fail('resource_ownership_unknown');
        }

        if (found.data) {
          inspected.push(found.data);
        }
      }

      for (const object of inspected) {
        const id = inspectedId(kind, object);

        if (
          id &&
          owns(inspectedLabels(object), expected) &&
          !targets.some((target) => target.kind === kind && target.id === id)
        ) {
          targets.push({
            kind,
            id,
            persistent:
              kind === 'volume' &&
              isPersistent(
                project,
                object,
                recorded.find((resource) => resource.id === id),
              ),
            running: activeStatuses.includes(object.State?.Status ?? ''),
          });
        }
      }
    }

    return succeed(targets);
  }

  async function dirty(workspace: Workspace): Promise<OperationResult<boolean>> {
    const worktrees = workspace.resources.filter(
      (resource) => resource.kind === 'worktree' && isOwned(resource),
    );

    for (const worktree of worktrees) {
      if (await exists(worktree.id)) {
        const status = await git(worktree.id, [
          '-C',
          worktree.id,
          'status',
          '--porcelain=v1',
          '--untracked-files=all',
        ]);

        if (!status.success) {
          return status;
        }

        if (!processSucceeded(status.data)) {
          return fail('git_failed');
        }

        if (status.data.stdout.trim()) {
          return succeed(true);
        }
      }
    }

    return succeed(false);
  }

  function saveWorkspace(workspace: Workspace): Promise<OperationResult<Workspace>> {
    return state.update(operationId, (registry) => {
      if (!registry.workspaces[workspace.id]) {
        return fail('workspace_not_found');
      }

      Object.assign(registry, {
        workspaces: { ...registry.workspaces, [workspace.id]: workspace },
      });

      return succeed(workspace);
    });
  }

  async function restore<T>(workspace: Workspace, failure: OperationResult<T>) {
    await state.journal(operationId, 'remove', workspace.id, 'aborted', failure.errors);

    const saved = await saveWorkspace({
      ...workspace,
      activeOperationId: null,
      lastOperationId: operationId,
    });

    return saved.success ? failure : saved;
  }

  async function stopContainers(targets: DockerTarget[]): Promise<OperationResult<void>> {
    const running = targets.filter((target) => target.kind === 'container' && target.running);

    if (!running.length) {
      return succeed(undefined);
    }

    const ids = running.map((target) => target.id);
    await state.journal(operationId, 'stop', ids.join(','), 'intent');
    const stopped = await docker.command(['stop', ...ids]);

    if (!stopped.success) {
      return stopped;
    }

    // Deletion proceeds only once every owned container is observed stopped.
    for (const id of ids) {
      const inspected = await docker.inspect('container', id);

      if (!inspected.success) {
        return inspected;
      }

      if (inspected.data && activeStatuses.includes(inspected.data.State?.Status ?? '')) {
        await state.journal(operationId, 'stop', id, 'failed', ['workspace_not_stopped']);

        return fail('workspace_not_stopped');
      }
    }

    await state.journal(operationId, 'stop', ids.join(','), 'completed');

    return succeed(undefined);
  }

  // The resource is gone when deletion succeeded or a follow-up inspection finds nothing.
  async function deleteDocker(target: DockerTarget): Promise<boolean> {
    const argv = {
      container: ['rm', target.id],
      network: ['network', 'rm', target.id],
      volume: ['volume', 'rm', target.id],
    }[target.kind];

    await state.journal(operationId, `delete_${target.kind}`, target.id, 'intent');
    const deleted = await docker.command(argv);

    if (deleted.success && processSucceeded(deleted.data)) {
      await state.journal(operationId, `delete_${target.kind}`, target.id, 'completed');

      return true;
    }

    const inspected = await docker.inspect(target.kind, target.id);
    const gone = inspected.success && inspected.data === null;

    await state.journal(
      operationId,
      `delete_${target.kind}`,
      target.id,
      gone ? 'completed' : 'failed',
      gone ? [] : ['cleanup_incomplete'],
    );

    return gone;
  }

  async function removeWorktree(
    workspace: Workspace,
    worktree: Resource,
    discardSource: boolean,
  ): Promise<boolean> {
    if (!(await exists(worktree.id))) {
      return true;
    }

    const repository = Object.values(workspace.repositories).find(
      (entry) => entry.workspacePath === worktree.id,
    );

    if (!repository) {
      return false;
    }

    await state.journal(operationId, 'worktree_remove', worktree.id, 'intent');

    // --force is used only when discarding source was explicitly authorized.
    const removed = await git(repository.primaryPath, [
      '-C',
      repository.primaryPath,
      'worktree',
      'remove',
      ...(discardSource ? ['--force'] : []),
      worktree.id,
    ]);

    const succeeded = removed.success && processSucceeded(removed.data);

    await state.journal(
      operationId,
      'worktree_remove',
      worktree.id,
      succeeded ? 'completed' : 'failed',
      succeeded ? [] : ['cleanup_incomplete'],
    );

    return succeeded;
  }

  // Only recorded paths inside the root are deleted, and directories only when empty. A recorded
  // parent of the root that now holds other content is shared and released untouched.
  async function removeFile(workspace: Workspace, file: Resource): Promise<boolean> {
    const inside = contains(workspace.root, file.id);

    if (!inside && !contains(file.id, workspace.root)) {
      return false;
    }

    try {
      const info = await Deno.lstat(file.id);

      if (info.isDirectory && !(await isEmptyDirectory(file.id))) {
        return !inside && file.id !== workspace.root;
      }

      await state.journal(operationId, 'file_remove', file.id, 'intent');
      await Deno.remove(file.id);
      await state.journal(operationId, 'file_remove', file.id, 'completed');

      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return true;
      }

      await state.journal(operationId, 'file_remove', file.id, 'failed', ['cleanup_incomplete']);

      return false;
    }
  }

  async function removeRoot(workspace: Workspace): Promise<boolean> {
    if (!(await exists(workspace.root))) {
      return true;
    }

    return removeFile(workspace, {
      kind: 'file',
      id: workspace.root,
      ownership: 'workspace',
      persistent: false,
      createdByOperation: null,
      state: 'present',
    });
  }

  async function deleteAll(
    workspace: Workspace,
    targets: DockerTarget[],
    discardSource: boolean,
  ): Promise<{ removed: Removed[]; residual: Resource[] }> {
    const removed: Removed[] = [];
    const residual: Resource[] = [];

    const keep = (kind: Resource['kind'], id: string, persistent: boolean) =>
      residual.push({
        kind,
        id,
        ownership: 'workspace',
        persistent,
        createdByOperation: null,
        state: 'present',
      });

    for (const target of targets) {
      if (await deleteDocker(target)) {
        removed.push({ kind: target.kind, id: target.id });
      } else {
        keep(target.kind, target.id, target.persistent);
      }
    }

    const worktrees = workspace.resources.filter(
      (resource) => resource.kind === 'worktree' && isOwned(resource),
    );

    for (const worktree of worktrees) {
      if (await removeWorktree(workspace, worktree, discardSource)) {
        removed.push({ kind: 'worktree', id: worktree.id });
      } else {
        keep('worktree', worktree.id, false);
      }
    }

    const files = workspace.resources
      .filter((resource) => resource.kind === 'file' && isOwned(resource))
      .sort(byDepth);

    for (const file of files.filter((entry) => contains(workspace.root, entry.id))) {
      if (await removeFile(workspace, file)) {
        removed.push({ kind: 'file', id: file.id });
      } else {
        keep('file', file.id, false);
      }
    }

    if (!(await removeRoot(workspace))) {
      keep('file', workspace.root, false);
    }

    for (const file of files.filter((entry) => !contains(workspace.root, entry.id))) {
      if (await removeFile(workspace, file)) {
        removed.push({ kind: 'file', id: file.id });
      } else {
        keep('file', file.id, false);
      }
    }

    return { removed, residual };
  }

  function residualInventory(workspace: Workspace, residual: Resource[]): Resource[] {
    const left = (resource: Pick<Resource, 'kind' | 'id'>) =>
      residual.some((entry) => entry.kind === resource.kind && entry.id === resource.id);

    const recorded = workspace.resources.map((resource) => ({
      ...resource,
      state: isOwned(resource) && !left(resource) ? ('removed' as const) : resource.state,
    }));

    const added = residual.filter(
      (entry) =>
        !recorded.some((resource) => resource.kind === entry.kind && resource.id === entry.id),
    );

    return [...recorded, ...added];
  }

  async function unregister(workspace: Workspace): Promise<OperationResult<void>> {
    return state.update(operationId, (registry) => {
      const workspaces = Object.fromEntries(
        Object.entries(registry.workspaces).filter(([id]) => id !== workspace.id),
      );

      Object.assign(registry, {
        workspaces,
        reservations: registry.reservations.filter(
          (reservation) => reservation.workspaceId !== workspace.id,
        ),
      });

      return succeed(undefined);
    });
  }

  async function apply({
    installation,
    project,
    name,
    deleteData,
    discardSource,
  }: RemoveInput): Promise<OperationResult<RemoveOutput>> {
    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const workspace = Object.values(registry.data.workspaces).find(
      (entry) => entry.installationId === installation.id && entry.name === name,
    );

    if (!workspace) {
      return fail('workspace_not_found');
    }

    const ownershipError = await validateOwnership(installation, workspace);

    if (ownershipError) {
      return fail(ownershipError);
    }

    const targets = await inventory(project, workspace);

    if (!targets.success) {
      return targets;
    }

    if (!deleteData && targets.data.some((target) => target.persistent)) {
      return fail('data_deletion_not_authorized');
    }

    const preflight = await dirty(workspace);

    if (!preflight.success) {
      return preflight;
    }

    if (preflight.data && !discardSource) {
      return fail('workspace_dirty');
    }

    await state.journal(operationId, 'remove', workspace.id, 'intent');

    const removing = await saveWorkspace({
      ...workspace,
      state: 'removing',
      activeOperationId: operationId,
    });

    if (!removing.success) {
      return removing;
    }

    const stopped = await stopContainers(targets.data);

    if (!stopped.success) {
      return restore(workspace, fail('workspace_not_stopped'));
    }

    const recheck = await dirty(workspace);

    if (!recheck.success) {
      return restore(workspace, recheck);
    }

    if (recheck.data && !discardSource) {
      return restore(workspace, fail('workspace_dirty'));
    }

    const { removed, residual } = await deleteAll(workspace, targets.data, discardSource);

    if (residual.length) {
      report.residual = residual.map(({ kind, id }) => ({ kind, id }));

      const saved = await saveWorkspace({
        ...workspace,
        state: 'failed',
        resources: residualInventory(workspace, residual),
        activeOperationId: null,
        lastOperationId: operationId,
      });

      await state.journal(operationId, 'remove', workspace.id, 'failed', ['cleanup_incomplete']);

      return saved.success ? fail('cleanup_incomplete') : saved;
    }

    const unregistered = await unregister(workspace);

    if (!unregistered.success) {
      return unregistered;
    }

    await state.journal(operationId, 'remove', workspace.id, 'completed');

    return succeed({
      workspaceId: workspace.id,
      removed,
      preservedBranches: Object.values(workspace.repositories).map(
        (repository) => repository.branch,
      ),
    });
  }

  return operation<RemoveInput, RemoveOutput>('Workspaces.Remove', trace, async (input) => {
    if (!input.name) {
      return fail('arguments_invalid');
    }

    if (input.name === 'default') {
      return fail('workspace_default_protected');
    }

    const lockKey = await workspaceCreationLockKey(input.installation.id, input.name);

    return state.lock(lockKey, operationId, () => apply(input), signal);
  });
}
