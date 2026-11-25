import { join, relative, resolve } from '@std/path';
import {
  attempt,
  fail,
  failWithDetails,
  type OperationResult,
  succeed,
  toolFailure,
} from '@/core/operation.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { definitionCopies } from '@/projects/definition-files.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { remainingPaths } from '@/infrastructure/root-cleanup.ts';
import { createGit } from '@/infrastructure/git.ts';
import { contains, containedPath } from '@/infrastructure/paths.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { listNamedWorkspaces } from '@/projects/marker.ts';
import { releaseSeeds } from '@/volumes/seed-cleanup.ts';
import { createSelect } from '@/projects/operations/select.ts';
import { removeDisposableFolder } from '@/stacks/lib/root-cleanup.ts';

type RemoveInput = {
  directory: string;
  name: string;
  deleteData: boolean;
  discardSource: boolean;
};

export type RemoveOutput = {
  name: string;
  folder: string;
  containers: string[];
  networks: string[];
  volumes: string[];
  worktrees: string[];
  // Removing a worktree keeps its Git branch; these are the branches that were left.
  branchesLeft: { repository: string; branch: string }[];
};

const composeProjectLabel = 'com.docker.compose.project';

// What a worktree holds that no branch or remote does: uncommitted or untracked changes, except
// the environment files Ace copied into it, and commits that only this checkout has.
async function unsavedWork({
  git,
  path,
  workspaceRoot,
  repository,
}: {
  git: ReturnType<typeof createGit>;
  path: string;
  workspaceRoot: string;
  repository: Manifest['repositories'][string];
}): Promise<OperationResult<string[]>> {
  const status = await git.status(path, {
    ignore: repository.environmentFiles.map((file) => file.destination),
  });

  if (!status.success) {
    return status;
  }

  const unpublished = await git.unpublishedCommits(path);

  if (!unpublished.success) {
    return unpublished;
  }

  const place = relative(workspaceRoot, path) || '.';

  return succeed([
    ...status.data.map((entry) => `${entry.slice(0, 3)}${join(place, entry.slice(3))}`),
    ...(unpublished.data > 0 ? [`${place}: ${unpublished.data} unpublished commit(s)`] : []),
  ]);
}

function identity(object: Inspection): string {
  return (object.Name ?? object.Id ?? '').replace(/^\//, '');
}

// Removes a named workspace: its Docker objects, its Git worktrees and its folder, in that order.
// Everything that can refuse is checked before anything is removed, and every step skips what is
// already gone, so an interrupted removal is finished by running it again.
export function createRemove({
  docker,
  inspection,
  runner,
  signal,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const { report } = trace;
  const git = createGit({ runner, signal });
  const Select = createSelect({ trace });

  function reportRemaining(paths: string[]) {
    report.cleanupComplete = false;
    report.cleanupRemaining = paths;
  }

  async function removeObjects(
    kind: 'container' | 'network' | 'volume',
    ids: string[],
  ): Promise<OperationResult<void>> {
    const argv = {
      container: ['rm', '--force'],
      network: ['network', 'rm'],
      volume: ['volume', 'rm'],
    }[kind];

    for (const id of ids) {
      const removed = await docker.command([...argv, id]);

      if (!removed.success) {
        return removed;
      }

      if (!processSucceeded(removed.data)) {
        return toolFailure('docker', 'docker_remove_failed', removed.data);
      }
    }

    return succeed(undefined);
  }

  return operation<RemoveInput, RemoveOutput>('Workspaces.Remove', trace, async (input) => {
    if (input.name === 'default') {
      return fail('workspace_default_protected');
    }

    const project = await attempt(trace, () => Select.execute({ directory: input.directory }));

    if (!project.success) {
      return project;
    }

    const named = await attempt(trace, () => listNamedWorkspaces(project.data));

    if (!named.success) {
      return named;
    }

    if (!named.data.includes(input.name)) {
      return fail('workspace_not_found');
    }

    const selected = await attempt(trace, () =>
      Select.execute({ directory: input.directory, workspace: input.name }),
    );

    if (!selected.success) {
      return selected;
    }

    const { manifest, workspaceRoot, composeProject } = selected.data;
    const primaryRoot = project.data.projectRoot;
    const label = `${composeProjectLabel}=${composeProject}`;

    // The folder must be a workspace folder next to the project, never the project itself.
    if (workspaceRoot === primaryRoot || contains(workspaceRoot, primaryRoot)) {
      return fail('workspace_root_invalid');
    }

    const volumes = await inspection.listByLabel('volume', label);

    if (!volumes.success) {
      return volumes;
    }

    // A volume ace.yaml declares with `persistent: false` is disposable; any other holds data.
    const holdsData = volumes.data.some(
      (volume) =>
        manifest.resources.volumes[volume.Labels?.['com.docker.compose.volume'] ?? '']
          ?.persistent !== false,
    );

    if (holdsData && !input.deleteData) {
      return fail('data_deletion_not_authorized');
    }

    const worktrees: { key: string; primaryPath: string; path: string }[] = [];
    const unsaved: string[] = [];

    for (const [key, repository] of Object.entries(manifest.repositories)) {
      const path = await containedPath(workspaceRoot, repository.path);

      if (path && (await exists(join(path, '.git')))) {
        worktrees.push({
          key,
          primaryPath: resolve(primaryRoot, manifest.compose.projectDirectory, repository.path),
          path,
        });

        const checked = await unsavedWork({ git, path, workspaceRoot, repository });

        if (!checked.success) {
          return checked;
        }

        unsaved.push(...checked.data);
      }
    }

    const copies = definitionCopies({
      manifest,
      projectRoot: primaryRoot,
      workspaceRoot,
      worktrees: worktrees.map(({ path }) => path),
    });

    // Anything else in the folder is not Ace's to delete.
    unsaved.push(
      ...(await foreignContents({
        workspaceRoot,
        worktrees: worktrees.map(({ path }) => path),
        copies,
        identical: true,
      })),
    );

    if (unsaved.length && !input.discardSource) {
      return failWithDetails('workspace_dirty', { stderr: unsaved.join('\n'), exitCode: null });
    }

    const branchesLeft: RemoveOutput['branchesLeft'] = [];

    for (const { key, path } of worktrees) {
      const branch = await git.currentBranch(path);

      if (!branch.success) {
        return branch;
      }

      if (branch.data) {
        branchesLeft.push({ repository: key, branch: branch.data });
      }
    }

    const containers = await inspection.listByLabel('container', label);
    const networks = await inspection.listByLabel('network', label);

    if (!containers.success) {
      return containers;
    }

    if (!networks.success) {
      return networks;
    }

    const removed: RemoveOutput = {
      name: input.name,
      folder: workspaceRoot,
      containers: containers.data.map(identity),
      networks: networks.data.map(identity),
      volumes: volumes.data.map(identity),
      worktrees: worktrees.map(({ path }) => path),
      branchesLeft,
    };

    for (const [kind, objects] of [
      ['container', containers.data],
      ['network', networks.data],
      ['volume', volumes.data],
    ] as const) {
      const done = await removeObjects(kind, objects.map(identity));

      if (!done.success) {
        return done;
      }
    }

    // The upper volumes went with the workspace's own; a snapshot no workspace uses goes too.
    const released = await attempt(trace, () =>
      releaseSeeds(docker, { projectId: manifest.project.id }),
    );

    if (!released.success) {
      return released;
    }

    removed.volumes.push(...released.data);

    // Everything that could hold work was checked above (or discarded on request), and the
    // copied environment files are untracked, so Git must be told to go on.
    const blocked: typeof worktrees = [];

    for (const worktree of worktrees) {
      const gone = await git.removeWorktree(worktree.primaryPath, worktree.path, { force: true });

      if (!gone.success) {
        if (gone.errors.includes('permission_denied')) {
          blocked.push(worktree);
        } else {
          reportRemaining(await remainingPaths(worktree.path));

          return gone;
        }
      }
    }

    if (blocked.length) {
      // Recheck foreign contents before authorizing removal of the whole workspace. A single
      // isolated mount handles all its blocked repositories, never one container per shard.
      const foreign = input.discardSource
        ? []
        : await foreignContents({
            workspaceRoot,
            worktrees: worktrees.map(({ path }) => path),
            copies,
            identical: true,
          });

      if (foreign.length) {
        return failWithDetails('workspace_dirty', { stderr: foreign.join('\n'), exitCode: null });
      }

      const cleared = await removeDisposableFolder({
        folder: workspaceRoot,
        project: composeProject,
        runner,
      });

      if (!cleared.complete) {
        reportRemaining(cleared.remaining);

        return failWithDetails('permission_denied', {
          stderr: cleared.remaining.join('\n') || 'Cleanup helper failed.',
          exitCode: null,
        });
      }

      for (const { primaryPath, path } of blocked) {
        const gone = await git.removeWorktree(primaryPath, path, { force: true, locked: true });

        if (!gone.success) {
          reportRemaining(await remainingPaths(path));

          return gone;
        }
      }
    }

    // What is left is Ace's own (the `.ace` folder, copied definition files); the folder goes
    // only when nothing else is in it, or when the user discarded it.
    const left =
      input.discardSource || !(await exists(workspaceRoot))
        ? []
        : await foreignContents({ workspaceRoot, worktrees: [], copies, identical: true });

    if (left.length) {
      return failWithDetails('workspace_dirty', { stderr: left.join('\n'), exitCode: null });
    }

    const remaining = await removeDisposableFolder({
      folder: workspaceRoot,
      project: composeProject,
      runner,
    });

    if (!remaining.complete) {
      reportRemaining(remaining.remaining);

      return failWithDetails('permission_denied', {
        stderr: remaining.remaining.join('\n') || 'Cleanup helper failed.',
        exitCode: null,
      });
    }

    return succeed(removed);
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}
