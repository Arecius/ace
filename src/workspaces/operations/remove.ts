import { decodeShares } from '@/stacks/lib/shareConfig.ts';
import { sayShareRemoved } from '@/stacks/operations/shareStop.ts';
import { join, resolve } from '@std/path';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';
import type { CopiedFile } from '@/projects/definitionFiles.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import type { Git } from '@/infrastructure/git.ts';
import { contains, containedPath } from '@/infrastructure/paths.ts';
import { processSucceeded, type ProcessRunner } from '@/infrastructure/process.ts';
import { listNamedWorkspaces } from '@/projects/namedWorkspaces.ts';
import { checkoutAnchor } from '@/projects/ownCheckout.ts';
import { type OwnSnapshots, Release } from '@/volumes/operations/release.ts';
import { snapshotOwners } from '@/projects/snapshotOwners.ts';
import { proxyRouteLabel } from '@/stacks/lib/proxyConfig.ts';
import {
  disconnectProxyFromStack,
  trySyncProxy,
  withProxyLock,
} from '@/stacks/operations/proxySync.ts';
import type { ResolvedWorkspace, ResolveOutput } from '@/projects/operations/resolve.ts';
import { Select } from '@/projects/operations/select.ts';
import { identity } from '@/workspaces/lib/dockerNames.ts';
import { workspaceCopies } from '@/workspaces/lib/environmentCopies.ts';
import { exists } from '@/workspaces/lib/exists.ts';
import { unsavedWork } from '@/workspaces/lib/unsavedWork.ts';
import { RemoveWorktrees } from '@/workspaces/operations/removeWorktrees.ts';

type RemoveInput = {
  docker: Docker;
  inspection: DockerInspection;
  runner: ProcessRunner;
  git: Git;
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

// What the validation found and the removal needs.
type Loaded = {
  projectId: string;
  // The project as the main checkout has it, which says which snapshots are its own.
  main: { manifest: ResolveOutput['manifest']; projectRoot: string };
  // The workspace's folder: all of the worktree, for a project below the top of its repository.
  worktreeRoot: string;
  projectDirectory: string;
  composeProject: string;
  worktrees: Worktree[];
  copies: CopiedFile[];
  branchesLeft: RemoveOutput['branchesLeft'];
  containers: Inspection[];
  networks: Inspection[];
  volumes: Inspection[];
  hadProxyRoutes: boolean;
};

// The worktrees a workspace has and what they hold that no branch or remote does.
type Checked = { worktrees: Worktree[]; unsaved: string[] };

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

export const Remove = operation({
  name: 'Workspaces.Remove',
  validate,
  process,
});

// Everything that can refuse before the first removal, and what the removal needs.
async function validate(input: RemoveInput): Promise<Loaded> {
  const { inspection, git } = input;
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
  const { manifest, workspaceRoot, worktreeRoot, composeProject } = selected;
  const primaryRoot = project.projectRoot;
  const label = `${composeProjectLabel}=${composeProject}`;

  // The folder must be a workspace folder next to the project, never the project itself.
  if (worktreeRoot === primaryRoot || contains(worktreeRoot, primaryRoot)) {
    return reject('workspace_root_invalid');
  }

  const volumes = await inspection.listByLabel('volume', label);

  if (holdsData(manifest, volumes) && !deleteData) {
    return reject('data_deletion_not_authorized');
  }

  const { worktrees, unsaved } = await checkedWorktrees(git, selected, primaryRoot);

  const copies = await workspaceCopies({
    manifest,
    projectRoot: primaryRoot,
    workspaceRoot,
    worktrees: worktrees.map(({ path }) => path),
  });

  // Anything else in the folder is not Ace's to delete.
  const projectDirectory = resolve(primaryRoot, manifest.compose.projectDirectory);

  unsaved.push(
    ...(await foreignContents({
      workspaceRoot: worktreeRoot,
      projectDirectory,
      worktrees: worktrees.map(({ path }) => path),
      copies,
      identical: true,
    })),
  );

  if (unsaved.length && !discardSource) {
    return rejectWithWords('workspace_dirty', unsaved.join('\n'));
  }

  const branchesLeft = await leftBranches(git, worktrees);
  const containers = await inspection.listByLabel('container', label);
  const networks = await inspection.listByLabel('network', label);

  const hadProxyRoutes = containers.some((container) =>
    Boolean(container.Config?.Labels?.[proxyRouteLabel]),
  );

  return {
    projectId: manifest.project.id,
    main: { manifest: project.manifest, projectRoot: primaryRoot },
    worktreeRoot,
    projectDirectory,
    composeProject,
    worktrees,
    copies,
    branchesLeft,
    containers,
    networks,
    volumes,
    hadProxyRoutes,
  };
}

async function process(input: RemoveInput, loaded: Loaded): Promise<RemoveOutput> {
  const { docker, inspection, runner, git, name, discardSource } = input;
  const { projectId, worktreeRoot, projectDirectory, composeProject } = loaded;
  const { worktrees, copies } = loaded;
  const { containers, networks, volumes, branchesLeft, hadProxyRoutes } = loaded;

  const removed: RemoveOutput = {
    name,
    folder: worktreeRoot,
    containers: containers.map(identity),
    networks: networks.map(identity),
    volumes: volumes.map(identity),
    worktrees: worktrees.map(({ path }) => path),
    branchesLeft,
  };

  if (hadProxyRoutes) {
    // The proxy is on the networks of a stack that routes and Docker will not remove those with it
    // on; no sync may join it again until they are gone.
    await withProxyLock(docker, async () => {
      await disconnectProxyFromStack(docker, composeProject, name);
      await removeDockerObjects(docker, loaded);
    });
  } else {
    await removeDockerObjects(docker, loaded);
  }

  // The upper volumes went with the workspace's own; a snapshot no workspace uses goes too.
  const own: OwnSnapshots = (snapshots) => snapshotOwners(loaded.main, snapshots);
  const released = await Release.execute({ docker, projectId, own });

  removed.volumes.push(...released.removed);

  if (released.notRemoved.length) {
    removed.volumesNotRemoved = released.notRemoved;
  }

  await RemoveWorktrees.execute({
    runner,
    git,
    workspaceRoot: worktreeRoot,
    projectDirectory,
    composeProject,
    worktrees,
    copies,
    discardSource,
  });

  if (hadProxyRoutes) {
    await trySyncProxy({ docker, inspection, workspace: name });
  }

  return removed;
}

// A volume ace.yaml declares with `persistent: false` is disposable; any other holds data.
function holdsData(manifest: ResolveOutput['manifest'], volumes: Inspection[]): boolean {
  for (const volume of volumes) {
    const declared = manifest.resources.volumes[volume.Labels?.['com.docker.compose.volume'] ?? ''];

    if (declared?.persistent !== false) {
      return true;
    }
  }

  return false;
}

// The worktrees the manifest's repositories have in the workspace, and what each holds that no
// branch or remote does.
async function checkedWorktrees(
  git: Git,
  selected: Pick<ResolvedWorkspace, 'manifest' | 'worktreeRoot' | 'projectPath'>,
  primaryRoot: string,
): Promise<Checked> {
  const { manifest, worktreeRoot, projectPath } = selected;
  const anchor = checkoutAnchor(manifest, primaryRoot, projectPath);
  const worktrees: Worktree[] = [];
  const unsaved: string[] = [];

  for (const [key, repository] of Object.entries(manifest.repositories)) {
    const path = await containedPath(worktreeRoot, repository.path);

    if (path && (await exists(join(path, '.git')))) {
      worktrees.push({ key, primaryPath: resolve(anchor, repository.path), path });

      unsaved.push(...(await unsavedWork({ git, path, workspaceRoot: worktreeRoot, repository })));
    }
  }

  return { worktrees, unsaved };
}

// The branch each worktree is on, which removing the worktree keeps.
async function leftBranches(
  git: Git,
  worktrees: Worktree[],
): Promise<RemoveOutput['branchesLeft']> {
  const branchesLeft: RemoveOutput['branchesLeft'] = [];

  for (const { key, path } of worktrees) {
    const branch = await git.currentBranch(path);

    if (branch) {
      branchesLeft.push({ repository: key, branch });
    }
  }

  return branchesLeft;
}

async function removeDockerObjects(
  docker: Docker,
  { containers, networks, volumes }: Loaded,
): Promise<void> {
  const shares = new Map(decodeShares(containers).map((share) => [share.container, share]));

  for (const [kind, objects] of [
    ['container', containers],
    ['network', networks],
    ['volume', volumes],
  ] as const) {
    await removeObjects(docker, kind, objects.map(identity), (id) => {
      const share = shares.get(id);

      if (share) {
        sayShareRemoved(share);
      }
    });
  }
}

async function removeObjects(
  docker: Docker,
  kind: 'container' | 'network' | 'volume',
  ids: string[],
  gone: (id: string) => void,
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

    gone(id);
  }
}
