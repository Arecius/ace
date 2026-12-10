import { decodeShares } from '@/stacks/lib/shareConfig.ts';
import { sayShareRemoved } from '@/stacks/operations/shareStop.ts';
import { join, relative, resolve } from '@std/path';
import { announce, recordChange } from '@/core/changes.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import { foreignContents } from '@/workspaces/queries/contents.ts';
import { sameBytes } from '@/infrastructure/fileCopies.ts';
import { rejectWithWords } from '@/workspaces/lib/refusal.ts';
import type { CopiedFile } from '@/workspaces/lib/definitionCopies.ts';
import type { Docker, DockerInspection, Inspection } from '@/docker/docker.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { ListNetworksByLabel } from '@/docker/operations/listNetworksByLabel.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { RemoveNetworks } from '@/docker/operations/removeNetworks.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import type { Git } from '@/git/git.ts';
import { FetchCurrentBranch } from '@/git/operations/fetchCurrentBranch.ts';
import { FetchStatus } from '@/git/operations/fetchStatus.ts';
import { FetchUnpublishedCount } from '@/git/operations/fetchUnpublishedCount.ts';
import { canonical, contains, containedPath, reachableStrictly } from '@/infrastructure/paths.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { listNamedWorkspaces } from '@/projects/queries/listNamedWorkspaces.ts';
import { checkoutAnchor, usesOwnCheckout } from '@/projects/lib/ownCheckout.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { type OwnSnapshots, Release } from '@/volumes/operations/release.ts';
import { FetchSnapshotOwners } from '@/volumes/operations/fetchSnapshotOwners.ts';
import { proxyRouteLabel } from '@/stacks/lib/proxyConfig.ts';
import {
  disconnectProxyFromStack,
  trySyncProxy,
  withProxyLock,
} from '@/stacks/operations/proxySync.ts';
import type { ResolvedWorkspace, ResolveOutput } from '@/projects/operations/resolve.ts';
import { Select } from '@/projects/operations/select.ts';
import { identity } from '@/workspaces/lib/dockerNames.ts';
import { environmentFilesRead } from '@/workspaces/queries/environmentFilesRead.ts';
import { notInCommit } from '@/workspaces/queries/notInCommit.ts';
import { workspaceCopies } from '@/workspaces/queries/workspaceCopies.ts';
import { holdsOtherProjects, worktreeUsers } from '@/workspaces/queries/worktreeUsers.ts';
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

// The other projects of the repository that keep the shared worktree: by their paths, `known` false
// when Ace could not tell whether they use it, `failure` the refusal that kept it from asking.
type Kept = { usedBy: string[]; known: boolean; failure: string | null };

// What of the source the removal deletes: the worktrees and the folder, or, while other projects
// keep the worktree, only this project's own files in it.
type Source = {
  worktrees: Worktree[];
  copies: CopiedFile[];
  branchesLeft: RemoveOutput['branchesLeft'];
  kept: Kept | null;
  ownFiles: string[];
};

// What the validation found and the removal needs.
type Loaded = Source & {
  projectId: string;
  // The project as the main checkout has it, which says which snapshots are its own.
  main: { manifest: ResolveOutput['manifest']; projectRoot: string };
  // The workspace's folder: all of the worktree, for a project below the top of its repository.
  worktreeRoot: string;
  projectDirectory: string;
  composeProject: string;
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
 * folder, in that order. A worktree another project of the repository still has a stack or data in
 * (or may have, when Ace cannot tell) stays: only this project's Docker objects, its `.ace` folder
 * and its environment-file copies go. Everything that can refuse is checked before anything is removed, and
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
 *   put there, and `discardSource` was not given; the details list what was found. A worktree that
 *   stays is not checked, but an edited environment-file copy of this project is.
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
  const { inspection } = input;
  const { directory, name, confirmed, deleteData } = input;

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
  const { manifest, worktreeRoot, composeProject } = selected;
  const primaryRoot = project.projectRoot;
  const label = { label: composeProjectLabel, value: composeProject };

  // The folder must be a workspace folder next to the project, never the project itself.
  if (worktreeRoot === primaryRoot || contains(worktreeRoot, primaryRoot)) {
    return reject('workspace_root_invalid');
  }

  const volumes = await ListVolumesByLabel.execute({ inspection, ...label });

  if (holdsData(manifest, volumes) && !deleteData) {
    return reject('data_deletion_not_authorized');
  }

  const kept = await keptBy(input, selected, primaryRoot);

  const source = kept
    ? await ownSource(input, selected, project, kept)
    : await wholeSource(input, selected, primaryRoot);

  const containers = await ListContainersByLabel.execute({ inspection, ...label });
  const networks = await ListNetworksByLabel.execute({ inspection, ...label });

  const hadProxyRoutes = containers.some((container) =>
    Boolean(container.Config?.Labels?.[proxyRouteLabel]),
  );

  return {
    projectId: manifest.project.id,
    main: { manifest: project.manifest, projectRoot: primaryRoot },
    worktreeRoot,
    projectDirectory: resolve(primaryRoot, manifest.compose.projectDirectory),
    composeProject,
    ...source,
    containers,
    networks,
    volumes,
    hadProxyRoutes,
  };
}

async function process(input: RemoveInput, loaded: Loaded): Promise<RemoveOutput> {
  const { docker, inspection, runner, git, name, discardSource } = input;
  const { projectId, worktreeRoot, projectDirectory, composeProject } = loaded;
  const { worktrees, copies, kept, ownFiles } = loaded;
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
  const own: OwnSnapshots = (snapshots) =>
    FetchSnapshotOwners.execute({ ...loaded.main, snapshots });

  const released = await Release.execute({ docker, projectId, own });

  removed.volumes.push(...released.removed);

  if (released.notRemoved.length) {
    removed.volumesNotRemoved = released.notRemoved;
  }

  if (kept) {
    await removeOwnFiles(ownFiles);
    sayKept(name, worktreeRoot, projectId, kept);
  } else {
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
  }

  if (hadProxyRoutes) {
    await trySyncProxy({ docker, inspection, workspace: name });
  }

  return removed;
}

// Who else keeps the worktree of a project's own checkout. A project below the top of its repository
// always asks; one at the top asks only when the worktree holds another ace.yaml, which one Git
// listing tells. A project with declared repositories or a folder workspace shares nothing.
async function keptBy(
  input: RemoveInput,
  selected: ResolvedWorkspace,
  primaryRoot: string,
): Promise<Kept | null> {
  const { git, inspection } = input;
  const { manifest, worktreeRoot, projectPath, workspaceName } = selected;

  if (!usesOwnCheckout(manifest)) {
    return null;
  }

  try {
    if (!projectPath && !(await holdsOtherProjects(git, worktreeRoot))) {
      return null;
    }

    const top = checkoutAnchor(manifest, primaryRoot, projectPath);

    const users = await worktreeUsers({
      top,
      worktreeRoot,
      workspace: workspaceName,
      projectPath: relative(top, primaryRoot),
      git,
      inspection,
    });

    if (!users.length) {
      return null;
    }

    return {
      usedBy: users.map((user) => user.projectPath),
      known: users.every(({ projectId }) => projectId !== undefined),
      failure: null,
    };
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return { usedBy: [], known: false, failure: error.errors[0]?.id ?? null };
  }
}

// The whole workspace goes: every worktree, checked for unsaved work, and anything in the folder
// Ace did not put there.
async function wholeSource(
  input: RemoveInput,
  selected: ResolvedWorkspace,
  primaryRoot: string,
): Promise<Source> {
  const { git, discardSource } = input;
  const { manifest, workspaceRoot, worktreeRoot } = selected;
  const { worktrees, unsaved } = await checkedWorktrees(git, selected, primaryRoot);

  const copies = await workspaceCopies({
    manifest,
    projectRoot: primaryRoot,
    workspaceRoot,
    worktrees: worktrees.map(({ path }) => path),
  });

  // Anything else in the folder is not Ace's to delete.
  unsaved.push(
    ...(await foreignContents({
      workspaceRoot: worktreeRoot,
      projectDirectory: resolve(primaryRoot, manifest.compose.projectDirectory),
      worktrees: worktrees.map(({ path }) => path),
      copies,
      identical: true,
    })),
  );

  if (unsaved.length && !discardSource) {
    return rejectWithWords('workspace_dirty', unsaved.join('\n'));
  }

  const branchesLeft = await leftBranches(git, worktrees);

  return { worktrees, copies, branchesLeft, kept: null, ownFiles: [] };
}

// The worktree stays, so no source is deleted: only this project's `.ace` folder and the
// environment files the workspace was given as copies from the main checkout, those Git does not
// hold. A copy that was edited is the user's work and goes only with `discardSource`.
async function ownSource(
  input: RemoveInput,
  selected: ResolvedWorkspace,
  main: { manifest: ResolveOutput['manifest']; projectRoot: string },
  kept: Kept,
): Promise<Source> {
  const { git, discardSource } = input;
  const { workspaceRoot, worktreeRoot } = selected;
  const { manifest, projectRoot } = main;
  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const folder = resolve(workspaceRoot, manifest.compose.projectDirectory);
  const read = await environmentFilesRead({ manifest, projectRoot, directory });
  const present: string[] = [];

  for (const file of read) {
    if (await reachableStrictly(join(folder, file))) {
      present.push(file);
    }
  }

  const copied = await notInCommit({ git, directory: folder, commit: 'HEAD', files: present });
  const edited: string[] = [];

  for (const file of copied) {
    if (!(await sameBytes(join(directory, file), join(folder, file)))) {
      edited.push(relative(worktreeRoot, join(folder, file)));
    }
  }

  if (edited.length && !discardSource) {
    return rejectWithWords('workspace_dirty', edited.join('\n'));
  }

  return {
    worktrees: [],
    copies: [],
    branchesLeft: [],
    kept,
    ownFiles: [join(workspaceRoot, '.ace'), ...copied.map((file) => join(folder, file))],
  };
}

// A file already gone is skipped, so an interrupted removal finishes when run again.
async function removeOwnFiles(paths: string[]): Promise<void> {
  const remaining: string[] = [];

  for (const path of paths) {
    try {
      await Deno.remove(path, { recursive: true });
    } catch (error) {
      if (!isSystemError(error)) {
        throw error;
      }

      if (!(error instanceof Deno.errors.NotFound)) {
        remaining.push(path);
      }
    }
  }

  if (remaining.length) {
    rejectWithWords('permission_denied', remaining.join('\n'), {
      cleanupComplete: false,
      cleanupRemaining: remaining,
    });
  }
}

function sayKept(workspace: string, folder: string, project: string, kept: Kept): void {
  const { usedBy, known, failure } = kept;

  announce({
    id: 'workspace_worktree_kept',
    workspace,
    folder,
    projects: usedBy,
    project,
    known,
    failure,
  });

  recordChange('worktreeKept', { folder, usedBy });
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

    if (path && (await reachableStrictly(join(path, '.git')))) {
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
    const branch = await FetchCurrentBranch.execute({ git, path });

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
  for (const id of ids) {
    if (kind === 'container') {
      await RemoveContainers.execute({ docker, ids: [id], strict: true });
    } else if (kind === 'network') {
      await RemoveNetworks.execute({ docker, ids: [id], strict: true });
    } else {
      await RemoveVolumes.execute({ docker, names: [id], strict: true });
    }

    gone(id);
  }
}

type UnsavedWorkInput = {
  git: Git;
  path: string;
  workspaceRoot: string;
  repository: Manifest['repositories'][string];
};

// What a worktree holds that no branch or remote does: uncommitted or untracked changes, except
// the environment files Ace copied into it, and commits that only this checkout has.
async function unsavedWork(input: UnsavedWorkInput): Promise<string[]> {
  const { git, path, workspaceRoot, repository } = input;

  const status = await FetchStatus.execute({
    git,
    path,
    ignore: repository.environmentFiles.map((file) => file.destination),
  });

  const unpublished = await FetchUnpublishedCount.execute({ git, path });
  const place = relative(workspaceRoot, path) || '.';

  return [
    ...status.map((entry) => `${entry.slice(0, 3)}${join(place, entry.slice(3))}`),
    ...(unpublished > 0 ? [`${place}: ${unpublished} unpublished commit(s)`] : []),
  ];
}
