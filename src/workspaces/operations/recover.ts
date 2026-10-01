import { dirname, join, resolve } from '@std/path';
import { fail, type Operation, type OperationResult, succeed } from '@/core/operation.ts';
import { createCompose, type ComposeInvocation } from '@/infrastructure/compose.ts';
import { createDocker, createDockerInspection, type Inspection } from '@/infrastructure/docker.ts';
import { createGit } from '@/infrastructure/git.ts';
import { hostEnvironment, processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import type { JournalRecord, State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import { manifestPathForWorkspace } from '@/projects/resolve.ts';
import type { Manifest, Project } from '@/projects/schemas.ts';
import { createRun } from '@/tasks/operations/run.ts';
import { labels, owns } from '@/workspaces/identity.ts';
import { workspaceCreationLockKey } from '@/workspaces/operations/create.ts';
import { closure } from '@/workspaces/selection.ts';
import type { Installation, Resource, Workspace } from '@/workspaces/schemas.ts';

export type RecoverInput = {
  installation: Installation;
  project: Project;
  name: string;
  resume: boolean;
  rollback: boolean;
  allowDestructive: boolean;
};

type Observed = 'present' | 'absent' | 'foreign' | 'unknown';

type Action = 'none' | 'reconciled' | 'replayed' | 'skipped' | 'removed' | 'residual';

export type StepReport = {
  step: string;
  target: string;
  outcome: string;
  observed: Observed;
  action: Action;
};

type DockerKind = 'container' | 'network' | 'volume';

type Removed = { kind: Resource['kind']; id: string };

export type RecoverOutput = {
  workspaceId: string;
  operationId: string | null;
  steps: StepReport[];
  // Objects carrying this workspace's exact ownership labels that the operation created.
  docker: { kind: DockerKind; id: string }[];
  overrides: StepReport[];
  removed: Removed[];
  workspaceState: Workspace['state'] | 'unregistered';
};

type DockerTarget = { kind: DockerKind; id: string; persistent: boolean };

type PathTarget = { kind: 'worktree' | 'file'; id: string; primaryPath?: string };

type Override = { operationId: string; report: StepReport };

type Inventory = {
  operationId: string | null;
  records: JournalRecord[];
  steps: StepReport[];
  docker: DockerTarget[];
  overrides: Override[];
};

// Journal outcomes that record intent without a terminal result.
const pendingOutcomes = ['intent', 'intended', 'planned', 'written'];

// Steps whose completion creates a path the registry should also record.
const creationSteps = ['create_workspace_root', 'worktree_add', 'write_marker', 'copy_file'];

// Docker steps safe to repeat as-is: Compose converges on the same objects.
const composeSteps: Record<string, (targets: string[]) => string[]> = {
  build: (targets) => ['build', ...targets],
  start: (targets) => ['up', '-d', ...targets],
};

const dockerSteps = [
  'build',
  'start',
  'task',
  'task_build',
  'task_prerequisites',
  'task_container',
];

const dockerKinds: DockerKind[] = ['container', 'network', 'volume'];

const overrideStep = 'environment_override';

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

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await Deno.readTextFile(path));
  } catch {
    return null;
  }
}

function inspectedLabels(inspection: Inspection): Record<string, string> {
  return inspection.Config?.Labels ?? inspection.Labels ?? {};
}

// Volumes are addressed by name; containers and networks by their full inspected ID.
function inspectedId(kind: DockerKind, inspection: Inspection): string {
  return (kind === 'volume' ? inspection.Name : inspection.Id) ?? '';
}

// Docker reports nanoseconds (containers, networks) or whole seconds (volumes).
function createdAt(inspection: Inspection): number {
  const created = inspection.Created ?? inspection.CreatedAt;

  return typeof created === 'string'
    ? Date.parse(created.replace(/(\.\d{3})\d+/, '$1'))
    : Number.NaN;
}

function isPersistent(manifest: Manifest, kind: DockerKind, inspection: Inspection): boolean {
  if (kind !== 'volume') {
    return false;
  }

  const key = inspectedLabels(inspection)['com.docker.compose.volume'];

  // An undeclared or unlabelled volume is treated as data.
  return manifest.resources.volumes[key ?? '']?.persistent ?? true;
}

// Latest outcome per (step, target), in order of first appearance.
function latest(records: JournalRecord[]): Omit<StepReport, 'observed' | 'action'>[] {
  const steps = new Map<string, Omit<StepReport, 'observed' | 'action'>>();

  for (const { step, target, outcome } of records) {
    const key = `${step}\n${target}`;
    const existing = steps.get(key);

    if (existing) {
      existing.outcome = outcome;
    } else {
      steps.set(key, { step, target, outcome });
    }
  }

  return [...steps.values()];
}

function recorded(workspace: Workspace, id: string): boolean {
  return workspace.resources.some((resource) => resource.id === id && resource.state !== 'removed');
}

// Unfinished steps, plus creation steps that completed before the registry recorded their path.
function unfinished(records: JournalRecord[], workspace: Workspace) {
  return latest(records).filter(
    ({ step, target, outcome }) =>
      step !== overrideStep &&
      (pendingOutcomes.includes(outcome) ||
        (creationSteps.includes(step) && outcome === 'completed' && !recorded(workspace, target))),
  );
}

// Tasks are replayed with their dependencies; any data-writing task makes the replay unsafe.
function taskPolicy(manifest: Manifest, task: string): 'replay' | 'destructive' | 'skip' {
  if (!manifest.tasks[task]) {
    return 'skip';
  }

  const order = closure(
    [task],
    Object.fromEntries(Object.entries(manifest.tasks).map(([id, entry]) => [id, entry.dependsOn])),
  );

  if (!order.success) {
    return 'skip';
  }

  const effects = order.data.map((id) => manifest.tasks[id].effect);

  if (effects.some((effect) => effect.startsWith('writes-'))) {
    return 'skip';
  }

  return effects.includes('destructive') ? 'destructive' : 'replay';
}

function ownedResource(kind: Resource['kind'], id: string, persistent = false): Resource {
  return {
    kind,
    id,
    ownership: 'workspace',
    persistent,
    createdByOperation: null,
    state: 'present',
  };
}

// The repository whose worktree the target is: recorded first, else mapped from the manifest.
function repositoryFor(
  project: Project,
  workspace: Workspace,
  target: string,
): { key: string; primaryPath: string } | null {
  const entry = Object.entries(workspace.repositories).find(
    ([, repository]) => repository.workspacePath === target,
  );

  if (entry) {
    return { key: entry[0], primaryPath: entry[1].primaryPath };
  }

  const mapped = Object.entries(project.manifest.repositories).find(
    ([, repository]) => resolve(workspace.root, repository.path) === target,
  );

  return mapped ? { key: mapped[0], primaryPath: resolve(project.root, mapped[1].path) } : null;
}

export function createRecover({
  state,
  trace,
  runner,
  signal,
}: {
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
}): Operation<RecoverInput, RecoverOutput> {
  const operationId = trace.invocationId;
  const { report } = trace;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const git = createGit({ runner, signal });
  const compose = createCompose({ runner, signal, stateDirectory: state.directory, trace });

  async function worktrees(primaryPath: string): Promise<OperationResult<string[]>> {
    const listed = await runner.run({
      executable: 'git',
      argv: ['-C', primaryPath, 'worktree', 'list', '--porcelain'],
      cwd: primaryPath,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: 30000,
      signal,
    });

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return fail('git_failed');
    }

    return succeed(
      listed.data.stdout
        .split('\n')
        .filter((line) => line.startsWith('worktree '))
        .map((line) => line.slice('worktree '.length)),
    );
  }

  // A matching path is not proof of ownership: a worktree must be registered with its primary
  // repository and a marker must name this workspace.
  async function observe(
    project: Project,
    workspace: Workspace,
    { step, target }: { step: string; target: string },
    created: DockerTarget[],
  ): Promise<OperationResult<Observed>> {
    if (step === 'worktree_add') {
      const repository = repositoryFor(project, workspace, target);

      if (!repository) {
        return succeed('unknown');
      }

      if (!(await exists(target))) {
        return succeed('absent');
      }

      const listed = await worktrees(repository.primaryPath);

      if (!listed.success) {
        return listed;
      }

      return succeed(listed.data.includes(target) ? 'present' : 'foreign');
    }

    if (step === 'write_marker') {
      if (!(await exists(target))) {
        return succeed('absent');
      }

      const marker = await readJson(target);

      return succeed(
        marker?.schemaVersion === 1 &&
          marker.workspaceId === workspace.id &&
          marker.installationId === workspace.installationId
          ? 'present'
          : 'foreign',
      );
    }

    if (['source_materialize', 'create_workspace_root', 'copy_file'].includes(step)) {
      return succeed((await exists(target)) ? 'present' : 'absent');
    }

    if (composeSteps[step]) {
      return succeed(created.length ? 'present' : 'absent');
    }

    return succeed('unknown');
  }

  // Objects with this workspace's exact ownership labels created since the operation began, plus
  // residuals an earlier rollback of the same operation recorded.
  async function createdObjects(
    project: Project,
    workspace: Workspace,
    crashed: string,
    since: number,
  ): Promise<OperationResult<DockerTarget[]>> {
    const expected = labels(project.manifest.project.id, workspace);
    const targets: DockerTarget[] = [];

    for (const kind of dockerKinds) {
      const listed = await inspection.listByLabel(kind, `dev.ace.workspace=${workspace.id}`);

      if (!listed.success) {
        return listed;
      }

      const residual = workspace.resources.filter(
        (resource) =>
          resource.kind === kind &&
          resource.createdByOperation === crashed &&
          resource.state !== 'removed',
      );

      const inspected = [...listed.data];

      for (const resource of residual) {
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

        const created =
          createdAt(object) >= since || residual.some((resource) => resource.id === id);

        if (
          id &&
          created &&
          owns(inspectedLabels(object), expected) &&
          !targets.some((target) => target.kind === kind && target.id === id)
        ) {
          targets.push({ kind, id, persistent: isPersistent(project.manifest, kind, object) });
        }
      }
    }

    return succeed(targets);
  }

  async function lockedOperations(): Promise<Set<string>> {
    const owners = new Set<string>();

    try {
      for await (const entry of Deno.readDir(join(state.directory, 'locks'))) {
        const owner = await readJson(join(state.directory, 'locks', entry.name, 'owner.json'));

        if (typeof owner?.operationId === 'string') {
          owners.add(owner.operationId);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    return owners;
  }

  // Task overrides live only while their operation holds its workspace lock, so a journaled
  // override whose operation holds no lock was left behind by a dead process.
  async function orphanedOverrides(): Promise<Override[]> {
    const directory = join(state.directory, 'overrides');
    const found: Override[] = [];
    const live = await lockedOperations();
    const names: string[] = [];

    try {
      for await (const entry of Deno.readDir(directory)) {
        if (entry.isFile && entry.name.endsWith('.json')) {
          names.push(entry.name);
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }

    for (const name of names.sort()) {
      const owner = name.split('.')[0];
      const path = join(directory, name);
      const replayed = live.has(owner) ? null : await state.replay(owner);

      const last = replayed?.success
        ? replayed.data.filter((record) => record.step === overrideStep && record.target === path)
        : [];

      const outcome = last.at(-1)?.outcome;

      if (outcome && outcome !== 'removed') {
        found.push({
          operationId: owner,
          report: {
            step: overrideStep,
            target: path,
            outcome,
            observed: 'present',
            action: 'none',
          },
        });
      }
    }

    return found;
  }

  async function inventory(
    project: Project,
    workspace: Workspace,
  ): Promise<OperationResult<Inventory>> {
    const crashed = workspace.activeOperationId;
    const overrides = await orphanedOverrides();

    if (!crashed) {
      return succeed({ operationId: null, records: [], steps: [], docker: [], overrides });
    }

    const replayed = await state.replay(crashed);

    if (!replayed.success) {
      return replayed;
    }

    const records = replayed.data;
    const pending = unfinished(records, workspace);

    const touchesDocker =
      records.some((record) => dockerSteps.includes(record.step)) ||
      workspace.resources.some(
        (resource) =>
          dockerKinds.includes(resource.kind as DockerKind) &&
          resource.createdByOperation === crashed,
      );

    // Docker timestamps have whole-second precision for volumes.
    const since = records.length
      ? Math.floor(Date.parse(records[0].timestamp) / 1000) * 1000
      : Number.POSITIVE_INFINITY;

    const created = touchesDocker
      ? await createdObjects(project, workspace, crashed, since)
      : succeed([]);

    if (!created.success) {
      return created;
    }

    const steps: StepReport[] = [];

    for (const entry of pending) {
      const observed = await observe(project, workspace, entry, created.data);

      if (!observed.success) {
        return observed;
      }

      steps.push({ ...entry, observed: observed.data, action: 'none' });
    }

    return succeed({ operationId: crashed, records, steps, docker: created.data, overrides });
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

  function unregister(workspace: Workspace): Promise<OperationResult<void>> {
    return state.update(operationId, (registry) => {
      Object.assign(registry, {
        workspaces: Object.fromEntries(
          Object.entries(registry.workspaces).filter(([id]) => id !== workspace.id),
        ),
        reservations: registry.reservations.filter(
          (reservation) => reservation.workspaceId !== workspace.id,
        ),
      });

      return succeed(undefined);
    });
  }

  async function removeOverrides(overrides: Override[]): Promise<boolean> {
    let complete = true;

    for (const override of overrides) {
      const { target } = override.report;

      let removed = true;

      try {
        await Deno.remove(target);
      } catch (error) {
        removed = error instanceof Deno.errors.NotFound;
      }

      if (removed) {
        await state.journal(override.operationId, overrideStep, target, 'removed');
      }

      override.report.action = removed ? 'removed' : 'residual';
      complete &&= removed;
    }

    return complete;
  }

  // A provisioning state cannot survive recovery: the operation that owned it is gone.
  function settledState(workspace: Workspace): Workspace['state'] {
    return workspace.state === 'creating' || workspace.state === 'removing'
      ? 'failed'
      : workspace.state;
  }

  // Compose renders relative paths against the project directory, so a replay must load the
  // workspace's own checkout of the definition, as `stack up` does, not the primary one.
  async function checkoutProject(
    installation: Installation,
    project: Project,
    workspace: Workspace,
  ): Promise<OperationResult<Project>> {
    const manifestPath = manifestPathForWorkspace({ installation, workspace });

    return manifestPath === project.manifestPath ? succeed(project) : loadProject(manifestPath);
  }

  async function replayCompose(
    checkoutOf: () => Promise<OperationResult<Project>>,
    workspace: Workspace,
    step: StepReport,
    invocation: { value?: ComposeInvocation },
  ): Promise<OperationResult<void>> {
    if (!invocation.value) {
      const registry = await state.read();

      if (!registry.success) {
        return registry;
      }

      const project = await checkoutOf();

      if (!project.success) {
        return project;
      }

      const prepared = await compose.prepare({
        project: project.data,
        workspace,
        reservations: registry.data.reservations.filter(
          (reservation) => reservation.workspaceId === workspace.id,
        ),
      });

      if (!prepared.success) {
        return prepared;
      }

      Object.assign(invocation, { value: prepared.data });
    }

    const argv = composeSteps[step.step](step.target.split(','));
    const crashed = workspace.activeOperationId as string;
    const result = await compose.command({ invocation: invocation.value!, argv });

    if (!result.success || !processSucceeded(result.data)) {
      await state.journal(crashed, step.step, step.target, 'failed', ['compose_failed']);

      return result.success ? fail('compose_failed') : result;
    }

    await state.journal(crashed, step.step, step.target, 'completed');

    return succeed(undefined);
  }

  async function resume(
    project: Project,
    checkoutOf: () => Promise<OperationResult<Project>>,
    workspace: Workspace,
    found: Inventory,
  ): Promise<OperationResult<{ output: RecoverOutput; tasks: StepReport[] }>> {
    const crashed = found.operationId as string;
    const resources = [...workspace.resources];
    const repositories = { ...workspace.repositories };
    const invocation: { value?: ComposeInvocation } = {};
    const tasks: StepReport[] = [];

    for (const step of found.steps) {
      step.action = 'skipped';

      if (composeSteps[step.step] && pendingOutcomes.includes(step.outcome)) {
        const replayed = await replayCompose(checkoutOf, workspace, step, invocation);

        if (!replayed.success) {
          return replayed;
        }

        step.action = 'replayed';
      } else if (step.step === 'task') {
        const checkout = await checkoutOf();

        if (!checkout.success) {
          return checkout;
        }

        if (taskPolicy(checkout.data.manifest, step.target) !== 'skip') {
          tasks.push(step);
        }
      } else if (creationSteps.includes(step.step) && step.observed === 'present') {
        if (step.step === 'worktree_add') {
          const repository = repositoryFor(project, workspace, step.target)!;
          const observed = await git.primary(step.target);

          if (!observed.success) {
            return observed;
          }

          repositories[repository.key] ??= {
            ...observed.data,
            primaryPath: repository.primaryPath,
          };
        }

        if (!recorded(workspace, step.target)) {
          resources.push({
            ...ownedResource(step.step === 'worktree_add' ? 'worktree' : 'file', step.target),
            createdByOperation: crashed,
          });
        }

        await state.journal(crashed, step.step, step.target, 'reconciled');
        step.action = 'reconciled';
      }
    }

    if (!(await removeOverrides(found.overrides))) {
      return fail('cleanup_incomplete');
    }

    // A resume that leaves the workspace failed is partial state: keep the crashed operation
    // active so a later resume or rollback still finds its inventory and reservations.
    const settled = settledState(workspace);

    const saved = await saveWorkspace({
      ...workspace,
      resources,
      repositories,
      state: settled,
      ...(settled === 'failed' ? {} : { activeOperationId: null, lastOperationId: crashed }),
    });

    if (!saved.success) {
      return saved;
    }

    if (saved.data.state === 'failed') {
      return fail('cleanup_incomplete');
    }

    return succeed({
      output: output(saved.data, found, [], saved.data.state),
      tasks,
    });
  }

  // Paths the crashed operation created: observed journal targets plus recorded residuals.
  function createdPaths(project: Project, workspace: Workspace, found: Inventory): PathTarget[] {
    const crashed = found.operationId as string;
    const targets: PathTarget[] = [];

    const add = (target: PathTarget) => {
      if (!targets.some((entry) => entry.id === target.id)) {
        targets.push(target);
      }
    };

    for (const step of found.steps) {
      if (step.observed === 'present' && step.step === 'worktree_add') {
        add({
          kind: 'worktree',
          id: step.target,
          primaryPath: repositoryFor(project, workspace, step.target)?.primaryPath,
        });
      } else if (step.observed === 'present' && step.step === 'write_marker') {
        add({ kind: 'file', id: step.target });

        // The marker's `.ace` directory is ours only inside a root this operation created.
        if (found.steps.some((entry) => entry.step === 'create_workspace_root')) {
          add({ kind: 'file', id: dirname(step.target) });
        }
      } else if (
        step.observed === 'present' &&
        (step.step === 'create_workspace_root' ||
          (step.step === 'copy_file' && step.outcome === 'completed'))
      ) {
        add({ kind: 'file', id: step.target });
      }
    }

    for (const entry of workspace.resources) {
      if (
        entry.createdByOperation === crashed &&
        entry.ownership === 'workspace' &&
        entry.state !== 'removed' &&
        (entry.kind === 'worktree' || entry.kind === 'file')
      ) {
        add({
          kind: entry.kind,
          id: entry.id,
          primaryPath: repositoryFor(project, workspace, entry.id)?.primaryPath,
        });
      }
    }

    return targets;
  }

  // The object is gone when deletion succeeded or a follow-up inspection finds nothing.
  async function deleteDocker(target: DockerTarget): Promise<boolean> {
    const argv = {
      container: ['rm', '--force', target.id],
      network: ['network', 'rm', target.id],
      volume: ['volume', 'rm', target.id],
    }[target.kind];

    await state.journal(operationId, `delete_${target.kind}`, target.id, 'intent');
    const deleted = await docker.command(argv);
    let gone = deleted.success && processSucceeded(deleted.data);

    if (!gone) {
      const inspected = await docker.inspect(target.kind, target.id);
      gone = inspected.success && inspected.data === null;
    }

    await state.journal(
      operationId,
      `delete_${target.kind}`,
      target.id,
      gone ? 'completed' : 'failed',
      gone ? [] : ['cleanup_incomplete'],
    );

    return gone;
  }

  async function removePath(target: PathTarget, directories: boolean): Promise<boolean> {
    let info: Deno.FileInfo;

    try {
      info = await Deno.lstat(target.id);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return true;
      }

      throw error;
    }

    if (info.isDirectory !== directories) {
      return false;
    }

    await state.journal(operationId, 'file_remove', target.id, 'intent');

    try {
      // Without `recursive`, a directory is removed only when empty: foreign content survives.
      await Deno.remove(target.id);
    } catch {
      await state.journal(operationId, 'file_remove', target.id, 'failed', ['cleanup_incomplete']);

      return false;
    }

    await state.journal(operationId, 'file_remove', target.id, 'completed');

    return true;
  }

  // Git refuses a worktree with modified or untracked source, which is then kept as residual.
  async function removeWorktree(target: PathTarget): Promise<boolean> {
    if (!(await exists(target.id))) {
      return true;
    }

    if (!target.primaryPath) {
      return false;
    }

    await state.journal(operationId, 'worktree_remove', target.id, 'intent');
    const removed = await git.removeWorktree(target.primaryPath, target.id);

    await state.journal(
      operationId,
      'worktree_remove',
      target.id,
      removed.success ? 'completed' : 'failed',
      removed.success ? [] : ['cleanup_incomplete'],
    );

    return removed.success;
  }

  // Files first, then worktrees, then directories that are empty by then; deepest paths first.
  async function removePaths(targets: PathTarget[]): Promise<Set<string>> {
    const gone = new Set<string>();
    const byDepth = [...targets].sort((left, right) => right.id.length - left.id.length);
    const files = byDepth.filter((target) => target.kind === 'file');

    for (const file of files) {
      if (await removePath(file, false)) {
        gone.add(file.id);
      }
    }

    for (const worktree of byDepth.filter((target) => target.kind === 'worktree')) {
      if (await removeWorktree(worktree)) {
        gone.add(worktree.id);
      }
    }

    for (const directory of files.filter((file) => !gone.has(file.id))) {
      if (await removePath(directory, true)) {
        gone.add(directory.id);
      }
    }

    return gone;
  }

  async function rollback(
    project: Project,
    workspace: Workspace,
    found: Inventory,
    allowDestructive: boolean,
  ): Promise<OperationResult<RecoverOutput>> {
    const crashed = found.operationId as string;

    // Deleting persistent volumes needs the explicit --allow-destructive authorization.
    const hasPersistentVolume = found.docker.some(
      (target) => target.kind === 'volume' && target.persistent,
    );

    if (hasPersistentVolume && !allowDestructive) {
      return fail('data_deletion_not_authorized');
    }

    const removed: Removed[] = [];
    const residual: Resource[] = [];

    for (const target of found.docker) {
      if (await deleteDocker(target)) {
        removed.push({ kind: target.kind, id: target.id });
      } else {
        residual.push(ownedResource(target.kind, target.id, target.persistent));
      }
    }

    const paths = createdPaths(project, workspace, found);
    const gone = await removePaths(paths);

    for (const target of paths) {
      if (gone.has(target.id)) {
        removed.push({ kind: target.kind, id: target.id });
      } else {
        residual.push(ownedResource(target.kind, target.id));
      }
    }

    const overridesRemoved = await removeOverrides(found.overrides);
    const left = (id: string) => residual.some((entry) => entry.id === id);

    for (const step of found.steps) {
      if (composeSteps[step.step]) {
        step.action = residual.some((entry) => dockerKinds.includes(entry.kind as DockerKind))
          ? 'residual'
          : 'none';
      } else if (creationSteps.includes(step.step) && step.observed === 'present') {
        step.action = left(step.target) ? 'residual' : 'removed';
      }
    }

    const fresh = workspace.lastOperationId === null;

    const kept = workspace.resources.filter(
      (entry) =>
        entry.createdByOperation !== crashed || !removed.some((target) => target.id === entry.id),
    );

    if (residual.length || !overridesRemoved) {
      report.residual = residual.map(({ kind, id }) => ({ kind, id }));

      const saved = await saveWorkspace({
        ...workspace,
        state: fresh ? 'failed' : settledState(workspace),
        resources: [
          ...kept,
          ...residual
            .filter((entry) => !kept.some((recordedEntry) => recordedEntry.id === entry.id))
            .map((entry) => ({ ...entry, createdByOperation: crashed })),
        ],
      });

      await state.journal(operationId, 'recover', workspace.id, 'failed', ['cleanup_incomplete']);

      return saved.success ? fail('cleanup_incomplete') : saved;
    }

    for (const step of found.steps) {
      await state.journal(crashed, step.step, step.target, 'rolled_back');
    }

    if (fresh) {
      const unregistered = await unregister(workspace);

      return unregistered.success
        ? succeed(output(workspace, found, removed, 'unregistered'))
        : unregistered;
    }

    const saved = await saveWorkspace({
      ...workspace,
      resources: kept,
      repositories: Object.fromEntries(
        Object.entries(workspace.repositories).filter(
          ([, repository]) =>
            !removed.some(
              (entry) => entry.kind === 'worktree' && entry.id === repository.workspacePath,
            ),
        ),
      ),
      state: settledState(workspace),
      activeOperationId: null,
      lastOperationId: crashed,
    });

    return saved.success ? succeed(output(saved.data, found, removed, saved.data.state)) : saved;
  }

  function output(
    workspace: Workspace,
    found: Inventory,
    removed: Removed[],
    workspaceState: RecoverOutput['workspaceState'],
  ): RecoverOutput {
    return {
      workspaceId: workspace.id,
      operationId: found.operationId,
      steps: found.steps,
      docker: found.docker.map(({ kind, id }) => ({ kind, id })),
      overrides: found.overrides.map((override) => override.report),
      removed,
      workspaceState,
    };
  }

  async function apply({
    installation,
    project,
    name,
    resume: resuming,
    rollback: rollingBack,
    allowDestructive,
  }: RecoverInput): Promise<OperationResult<{ output: RecoverOutput; tasks: StepReport[] }>> {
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

    // Replay authorization is checked before any Docker, Git or registry access.
    if (resuming && workspace.activeOperationId) {
      const replayed = await state.replay(workspace.activeOperationId);

      if (!replayed.success) {
        return replayed;
      }

      // Replay runs the workspace's own checkout of the definition, so that checkout, not the
      // primary, decides which pending tasks are destructive.
      const pendingTasks = unfinished(replayed.data, workspace).filter(
        ({ step }) => step === 'task',
      );

      let destructive = false;

      if (pendingTasks.length) {
        const checkout = await checkoutProject(installation, project, workspace);

        if (!checkout.success) {
          return checkout;
        }

        destructive = pendingTasks.some(
          ({ target }) => taskPolicy(checkout.data.manifest, target) === 'destructive',
        );
      }

      if (destructive && !allowDestructive) {
        return fail('data_deletion_not_authorized');
      }
    }

    const found = await inventory(project, workspace);

    if (!found.success) {
      return found;
    }

    if (!resuming && !rollingBack) {
      return succeed({ output: output(workspace, found.data, [], workspace.state), tasks: [] });
    }

    if (found.data.steps.some((step) => step.observed === 'foreign')) {
      return fail('resource_ownership_unknown');
    }

    await state.journal(operationId, 'recover', workspace.id, 'intent');

    if (!found.data.operationId) {
      const complete = await removeOverrides(found.data.overrides);

      return complete
        ? succeed({ output: output(workspace, found.data, [], workspace.state), tasks: [] })
        : fail('cleanup_incomplete');
    }

    if (rollingBack) {
      const rolledBack = await rollback(project, workspace, found.data, allowDestructive);

      if (!rolledBack.success) {
        return rolledBack;
      }

      await state.journal(operationId, 'recover', workspace.id, 'completed');

      return succeed({ output: rolledBack.data, tasks: [] });
    }

    const resumed = await resume(
      project,
      () => checkoutProject(installation, project, workspace),
      workspace,
      found.data,
    );

    if (resumed.success) {
      await state.journal(operationId, 'recover', workspace.id, 'completed');
    }

    return resumed;
  }

  // Replayed tasks take the workspace lock themselves, so they run after recovery releases it.
  async function replayTasks(
    project: Project,
    workspace: Workspace,
    tasks: StepReport[],
  ): Promise<OperationResult<void>> {
    const Run = createRun({
      state,
      compose,
      inspection,
      cleanupDocker: createDocker({ runner, signal: new AbortController().signal }),
      trace,
      signal,
    });

    for (const step of tasks) {
      const ran = await Run.execute({
        project,
        workspace,
        task: step.target,
        forwarded: [],
        dataDeletion: taskPolicy(project.manifest, step.target) === 'destructive',
      });

      if (!ran.success) {
        return ran;
      }

      step.action = 'replayed';
    }

    return succeed(undefined);
  }

  return operation<RecoverInput, RecoverOutput>('Workspaces.Recover', trace, async (input) => {
    if (!input.name || (input.resume && input.rollback)) {
      return fail('arguments_invalid');
    }

    const lockKey = await workspaceCreationLockKey(input.installation.id, input.name);
    const recovered = await state.lock(lockKey, operationId, () => apply(input), signal);

    if (!recovered.success || !recovered.data.tasks.length) {
      return recovered.success ? succeed(recovered.data.output) : recovered;
    }

    const registry = await state.read();

    if (!registry.success) {
      return registry;
    }

    const workspace = registry.data.workspaces[recovered.data.output.workspaceId];

    if (!workspace) {
      return fail('workspace_not_found');
    }

    const checkout = await checkoutProject(input.installation, input.project, workspace);

    if (!checkout.success) {
      return checkout;
    }

    const replayed = await replayTasks(checkout.data, workspace, recovered.data.tasks);

    return replayed.success ? succeed(recovered.data.output) : replayed;
  });
}
