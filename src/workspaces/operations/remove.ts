import { join, relative, resolve } from '@std/path';
import { operation, reject, rejectTool, unwrap, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';
import { definitionCopies } from '@/projects/definition-files.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { remainingPaths } from '@/infrastructure/root-cleanup.ts';
import { createGit } from '@/infrastructure/git.ts';
import { contains, containedPath } from '@/infrastructure/paths.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { listNamedWorkspaces } from '@/projects/marker.ts';
import { createRelease } from '@/volumes/operations/release.ts';
import { createSelect } from '@/projects/operations/select.ts';
import { removeDisposableFolder } from '@/stacks/lib/root-cleanup.ts';

type RemoveInput = {
  directory: string;
  name: string;
  // The user said yes to the removal.
  confirmed: boolean;
  deleteData: boolean;
  discardSource: boolean;
};

export type RemoveOutput = {
  name: string;
  folder: string;
  containers: string[];
  networks: string[];
  volumes: string[];
  // Seed volumes Docker refused to delete; present only when there were some.
  volumesNotRemoved?: string[];
  worktrees: string[];
  // Removing a worktree keeps its Git branch; these are the branches that were left.
  branchesLeft: { repository: string; branch: string }[];
};

type Worktree = { key: string; primaryPath: string; path: string };

const composeProjectLabel = 'com.docker.compose.project';

/**
 * Workspaces.Remove: removes a named workspace: its Docker objects, its Git worktrees and its
 * folder, in that order. Everything that can refuse is checked before anything is removed, and
 * every step skips what is already gone, so an interrupted removal is finished by running it
 * again. A refusal of the project selection, of Git or of Docker passes through.
 *
 * @returns What was removed, and the branches its worktrees left behind.
 * @error `workspace_default_protected`: `default` is the project's own checkout.
 * @error `confirmation_required`: `confirmed` was not given.
 * @error `workspace_not_found`: the project has no workspace of that name.
 * @error `workspace_root_invalid`: the workspace's folder is the project's, or holds it.
 * @error `data_deletion_not_authorized`: a volume holds data and `deleteData` was not given.
 * @error `workspace_dirty`: a worktree holds unsaved work, or the folder holds what Ace did not
 *   put there, and `discardSource` was not given; the details list what was found.
 * @error `docker_remove_failed`: Docker refused to remove a container, a network or a volume.
 * @error `permission_denied`: the folder could not be emptied; the fields `cleanupComplete` and
 *   `cleanupRemaining` say what is left. A worktree Git could not remove carries the same fields.
 */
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
  const git = createGit({ runner, signal });
  const Select = createSelect({ trace });
  const Release = createRelease({ docker, trace });

  return operation({
    name: 'Workspaces.Remove',
    trace,
    validate,

    async process({ name, discardSource }: RemoveInput, loaded) {
      const { projectId, workspaceRoot, composeProject, worktrees, copies } = loaded;
      const { containers, networks, volumes, branchesLeft } = loaded;

      const removed: RemoveOutput = {
        name,
        folder: workspaceRoot,
        containers: containers.map(identity),
        networks: networks.map(identity),
        volumes: volumes.map(identity),
        worktrees: worktrees.map(({ path }) => path),
        branchesLeft,
      };

      for (const [kind, objects] of [
        ['container', containers],
        ['network', networks],
        ['volume', volumes],
      ] as const) {
        await removeObjects(kind, objects.map(identity));
      }

      // The upper volumes went with the workspace's own; a snapshot no workspace uses goes too.
      const released = await Release.execute({ projectId });

      removed.volumes.push(...released.removed);

      if (released.notRemoved.length) {
        removed.volumesNotRemoved = released.notRemoved;
      }

      // Everything that could hold work was checked above (or discarded on request), and the
      // copied environment files are untracked, so Git must be told to go on.
      const blocked: Worktree[] = [];

      for (const worktree of worktrees) {
        const gone = await attempt(null, () =>
          git.removeWorktree(worktree.primaryPath, worktree.path, { force: true }),
        );

        if (!gone.success) {
          if (gone.errors.some(({ id }) => id === 'permission_denied')) {
            blocked.push(worktree);
          } else {
            unwrap(gone, remainingFields(await remainingPaths(worktree.path)));
          }
        }
      }

      if (blocked.length) {
        // Recheck foreign contents before authorizing removal of the whole workspace. A single
        // isolated mount handles all its blocked repositories, never one container per shard.
        const foreign = discardSource
          ? []
          : await foreignContents({
              workspaceRoot,
              worktrees: worktrees.map(({ path }) => path),
              copies,
              identical: true,
            });

        if (foreign.length) {
          return rejectWithWords('workspace_dirty', foreign.join('\n'));
        }

        await emptyFolder(workspaceRoot, composeProject);

        for (const { primaryPath, path } of blocked) {
          const gone = await attempt(null, () =>
            git.removeWorktree(primaryPath, path, { force: true, locked: true }),
          );

          if (!gone.success) {
            unwrap(gone, remainingFields(await remainingPaths(path)));
          }
        }
      }

      // What is left is Ace's own (the `.ace` folder, copied definition files); the folder goes
      // only when nothing else is in it, or when the user discarded it.
      const left =
        discardSource || !(await exists(workspaceRoot))
          ? []
          : await foreignContents({ workspaceRoot, worktrees: [], copies, identical: true });

      if (left.length) {
        return rejectWithWords('workspace_dirty', left.join('\n'));
      }

      await emptyFolder(workspaceRoot, composeProject);

      return removed;
    },
  });

  // Everything that can refuse before the first removal, and what the removal needs.
  async function validate(input: RemoveInput) {
    const { directory, name, confirmed, deleteData, discardSource } = input;

    if (name === 'default') {
      return reject('workspace_default_protected');
    }

    if (!confirmed) {
      return reject('confirmation_required');
    }

    const project = await Select.execute({ directory });
    const named = await listNamedWorkspaces(project);

    if (!named.includes(name)) {
      return reject('workspace_not_found');
    }

    const selected = await Select.execute({ directory, workspace: name });
    const { manifest, workspaceRoot, composeProject } = selected;
    const primaryRoot = project.projectRoot;
    const label = `${composeProjectLabel}=${composeProject}`;

    // The folder must be a workspace folder next to the project, never the project itself.
    if (workspaceRoot === primaryRoot || contains(workspaceRoot, primaryRoot)) {
      return reject('workspace_root_invalid');
    }

    const volumes = await inspection.listByLabel('volume', label);

    // A volume ace.yaml declares with `persistent: false` is disposable; any other holds data.
    const holdsData = volumes.some(
      (volume) =>
        manifest.resources.volumes[volume.Labels?.['com.docker.compose.volume'] ?? '']
          ?.persistent !== false,
    );

    if (holdsData && !deleteData) {
      return reject('data_deletion_not_authorized');
    }

    const worktrees: Worktree[] = [];
    const unsaved: string[] = [];

    for (const [key, repository] of Object.entries(manifest.repositories)) {
      const path = await containedPath(workspaceRoot, repository.path);

      if (path && (await exists(join(path, '.git')))) {
        worktrees.push({
          key,
          primaryPath: resolve(primaryRoot, manifest.compose.projectDirectory, repository.path),
          path,
        });

        unsaved.push(...(await unsavedWork({ git, path, workspaceRoot, repository })));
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

    if (unsaved.length && !discardSource) {
      return rejectWithWords('workspace_dirty', unsaved.join('\n'));
    }

    const branchesLeft: RemoveOutput['branchesLeft'] = [];

    for (const { key, path } of worktrees) {
      const branch = await git.currentBranch(path);

      if (branch) {
        branchesLeft.push({ repository: key, branch });
      }
    }

    const containers = await attempt(null, () => inspection.listByLabel('container', label));
    const networks = await attempt(null, () => inspection.listByLabel('network', label));

    return {
      projectId: manifest.project.id,
      workspaceRoot,
      composeProject,
      worktrees,
      copies,
      branchesLeft,
      containers: unwrap(containers),
      networks: unwrap(networks),
      volumes,
    };
  }

  async function removeObjects(
    kind: 'container' | 'network' | 'volume',
    ids: string[],
  ): Promise<void> {
    const argv = {
      container: ['rm', '--force'],
      network: ['network', 'rm'],
      volume: ['volume', 'rm'],
    }[kind];

    for (const id of ids) {
      const removed = await docker.command([...argv, id]);

      if (!processSucceeded(removed)) {
        rejectTool('docker', 'docker_remove_failed', removed);
      }
    }
  }

  // Deletes the folder, through the helper that can remove what a container left as another user.
  async function emptyFolder(folder: string, project: string): Promise<void> {
    const cleared = await removeDisposableFolder({ folder, project, runner });

    if (!cleared.complete) {
      rejectWithWords(
        'permission_denied',
        cleared.remaining.join('\n') || 'Cleanup helper failed.',
        remainingFields(cleared.remaining),
      );
    }
  }
}

// What a removal that stopped half way left on disk, for the report.
function remainingFields(paths: string[]) {
  return { cleanupComplete: false, cleanupRemaining: paths };
}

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
}): Promise<string[]> {
  const status = await git.status(path, {
    ignore: repository.environmentFiles.map((file) => file.destination),
  });

  const unpublished = await git.unpublishedCommits(path);
  const place = relative(workspaceRoot, path) || '.';

  return [
    ...status.map((entry) => `${entry.slice(0, 3)}${join(place, entry.slice(3))}`),
    ...(unpublished > 0 ? [`${place}: ${unpublished} unpublished commit(s)`] : []),
  ];
}

function identity(object: Inspection): string {
  return (object.Name ?? object.Id ?? '').replace(/^\//, '');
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
