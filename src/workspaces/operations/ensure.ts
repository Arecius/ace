import { recordChange } from '@/core/changes.ts';
import { join, relative, resolve } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { isSystemError, onSystemError } from '@/core/systemError.ts';
import type { Git } from '@/git/git.ts';
import { AddWorktree, type GitRepository } from '@/git/operations/addWorktree.ts';
import { ValidateVersion } from '@/git/operations/validateVersion.ts';
import { copyIfMissing, linkIfMissing } from '@/infrastructure/fileCopies.ts';
import { canonical, containedPath, contains, lstat } from '@/infrastructure/paths.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { foreignContents } from '@/workspaces/queries/contents.ts';
import { rejectWithWords } from '@/workspaces/lib/refusal.ts';
import type { CopiedFile } from '@/workspaces/lib/definitionCopies.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { insideCheckout } from '@/workspaces/lib/environmentCopies.ts';
import { environmentFilesRead } from '@/workspaces/queries/environmentFilesRead.ts';
import { notInCommit } from '@/workspaces/queries/notInCommit.ts';
import { workspaceCopies } from '@/workspaces/queries/workspaceCopies.ts';
import {
  checkoutAnchor,
  ownCheckoutKey,
  usesOwnCheckout,
  withOwnCheckoutCopies,
} from '@/workspaces/lib/ownCheckout.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';
import { gitConfigBase } from '@/workspaces/queries/gitConfigBase.ts';
import { readWorkspaceMarker } from '@/workspaces/queries/readWorkspaceMarker.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { ListCheckoutsBehind } from '@/git/operations/listCheckoutsBehind.ts';
import { ListRecordedWorktrees } from '@/git/operations/listRecordedWorktrees.ts';
import { FetchCheckoutRoot } from '@/git/operations/fetchCheckoutRoot.ts';
import { FetchCommit } from '@/git/operations/fetchCommit.ts';
import { FetchCurrentBranch } from '@/git/operations/fetchCurrentBranch.ts';
import { FetchFolderExists } from '@/git/operations/fetchFolderExists.ts';
import { ListWorktrees } from '@/git/operations/listWorktrees.ts';
import { otherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';
import { ownWorkspacesRoot } from '@/workspaces/lib/ownWorkspacesRoot.ts';
import { worktreeLinks } from '@/workspaces/queries/worktreeLinks.ts';
import { checkoutProjects } from '@/workspaces/queries/worktreeUsers.ts';

export type EnsureInput = {
  git: Git;
  // The project the workspace belongs to, derived from the current directory.
  context: Pick<DerivedContext, 'manifest' | 'projectRoot'>;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
  notice?: NoticeSink;
};

// What a new worktree of the project's own checkout starts from.
export type WorkspaceStart = {
  branch: string;
  startCommit: string;
  startedFrom: 'checkout' | 'branch' | 'origin_branch';
};

type Ensured = { workspaceRoot: string; start?: WorkspaceStart };

type Repository = { key: string; primaryPath: string; workspacePath: string };

// The folder of the workspace, `worktreeRoot`, where each repository goes in it, and the project's
// folder in it, `workspaceRoot`: the same folder unless the project is below the top of its
// repository.
type Located = { workspaceRoot: string; worktreeRoot: string; repositories: Repository[] };

// The worktree another project of the repository already made for the workspace, and its branch;
// on no branch, the commit it is on instead.
type Shared =
  | { folder: string; branch: string }
  | { folder: string; branch: null; commit: string | null };

// What the validation found: that, the manifest the workspace is made from and, when the workspace
// takes a worktree another project of the repository made, that worktree.
type Loaded = Located & { manifest: Manifest; ownCheckout?: boolean; shared?: Shared };

// The worktree of the project's own checkout already in the workspace folder, read only when the
// repository holds other projects or the project is below its top: its branch, empty when detached,
// and the commit it is on.
type Existing = { branch: string; commit: string | null } | null;

// The input with the project's path from the top of its repository; see `checkoutOf`.
type Placed = EnsureInput & { projectPath: string; existing?: Existing };

type InspectInput = Placed & Located;

// `gitMissing`: the workspace needs a worktree and the project is in no Git repository.
type Chosen = { manifest: Manifest; projectPath: string; gitMissing: boolean };

// What the commit a worktree of the project's own checkout is made from lacks: the Compose files,
// which must be committed, and the environment files to copy from the main checkout.
type Lacking = { composeFiles: string[]; environmentFiles: string[] };

/**
 * Workspaces.Ensure: creates the named workspace folder next to the project: a Git worktree per
 * declared repository and the definition files no worktree provides, as links to the project's
 * (copies where the system makes no links; the environment files always). A folder workspace, which has
 * no worktree, also gets the marker that makes it one, last. A project that declares no repository gets a worktree of its own
 * checkout, unless `workspaces.mode` is `directory`, which gets a folder with the definition files.
 * Below the top of its repository that worktree is of the whole repository and the project's
 * folder in it is the workspace's, which holds Ace's folder. The projects of one repository share
 * it: a worktree another one made is taken as it is, on its branch, and only this project's own
 * files are added to it. An existing folder is only used when it is empty,
 * already this workspace's, or what an interrupted creation of it left; every step skips what
 * already exists, so an interrupted run is finished by running it again.
 *
 * @returns The folder of the workspace and, when this call made the worktree of the project's own
 *   checkout, the branch and commit it starts from (`start`).
 * @error `workspace_name_invalid`: the name is not one a workspace can have.
 * @error `repository_unknown`: a branch was given for a repository the project does not declare.
 * @error `workspace_git_required`: no repository is declared, `workspaces.mode` is not
 *   `directory` and the project is in no Git repository.
 * @error `compose_directory_outside_repository`: the project is its own checkout and its Compose
 *   project directory is outside the repository, which the worktree is a copy of.
 * @error `git_too_old` (`installed`, `minimum`): worktrees are to be made and Git is too old.
 * @error `workspace_project_folder_missing` (`branch`, `folder`): the commit the worktree of a
 *   project below the top of its repository would be made from, or the worktree another project of
 *   the repository already made, lacks the project's folder. Reason `detached` (`worktree`,
 *   `commit`, `folder`): that worktree is on no branch.
 * @error `project_id_shared` (`project`, `folder`): another project of the repository, at `folder`
 *   below its top, has the same id; their stacks could not be told apart.
 * @error `git_failed`: the files of the project's own checkout could not be listed.
 * @error `workspace_commit_required`: the commit the project's own checkout would be made from
 *   lacks a Compose file; the details list them. Environment files it lacks are copied instead.
 * @error `repository_path_invalid`: a declared repository would land outside the workspace folder.
 * @error `source_path_invalid`: an environment file to copy from the project is missing, the
 *   workspace folder is a link, or the marker would be written through a link.
 * @error `workspace_path_exists`: the path is not a folder, or holds what Ace did not put there.
 * @error `workspaces_folder_shared`: another checkout of the project has a workspace of this name
 *   in the same workspaces folder; the fields `checkout`, `folder` and `suggested` say which, where
 *   and what `git config ace.workspacesRoot` can be set to.
 * @error `workspace_owned_elsewhere`: the folder is the workspace of another project or repository.
 * @error `permission_required`: the system refused access to a path.
 * @error `workspace_creation_failed`: the system refused a step in any other way.
 */
export const Ensure = operation({
  name: 'Workspaces.Ensure',
  validate,
  process,
});

// Everything that can refuse is checked here, before the first change.
async function validate(input: EnsureInput): Promise<Loaded> {
  const chosen = await refusingSystemErrors(workspaceManifest(input));
  const { manifest, projectPath, gitMissing } = chosen;
  const asked = { ...withManifest(input, manifest), projectPath };
  const errors = inputErrors(asked);

  if (errors.length) {
    return reject(...errors);
  }

  if (usesOwnCheckout(manifest) && !(await refusingSystemErrors(composeInside(asked)))) {
    return reject('compose_directory_outside_repository');
  }

  if (gitMissing) {
    return reject('workspace_git_required');
  }

  // The folder is made before the first worktree, so Git is asked about before that.
  if (Object.keys(manifest.repositories).length) {
    await ValidateVersion.execute({ git: input.git, path: input.context.projectRoot });
  }

  const located = await refusingSystemErrors(locate(asked));

  if (!usesOwnCheckout(manifest)) {
    return { ...located, manifest };
  }

  const others = await refusingSystemErrors(otherProjects(asked));
  const sharing = projectPath !== '' || others.length > 0;
  const existing = sharing ? await refusingSystemErrors(existingWorktree(asked, located)) : null;
  const placed = { ...asked, existing };

  if (projectPath) {
    await refusingSystemErrors(refuseMissingFolder(placed, located));
  }

  const { composeFiles, environmentFiles } = await refusingSystemErrors(lacking(placed));

  if (composeFiles.length) {
    return rejectWithWords('workspace_commit_required', composeFiles.join('\n'));
  }

  const copied = withOwnCheckoutCopies(manifest, environmentFiles);
  const shared = await sharedWorktree({ existing, others, located });

  return { ...located, manifest: copied, ownCheckout: true, ...(shared ? { shared } : {}) };
}

async function process(input: EnsureInput, loaded: Loaded): Promise<Ensured> {
  return refusingSystemErrors(create(withManifest(input, loaded.manifest), loaded));
}

function withManifest(input: EnsureInput, manifest: Manifest): EnsureInput {
  return { ...input, context: { ...input.context, manifest } };
}

// The manifest the workspace is made from, by the rule of `default`: a project that declares no
// repository is its own checkout there too, at the top of its repository or below it; in no
// repository it can only have the folder it must ask for.
async function workspaceManifest(input: EnsureInput): Promise<Chosen> {
  const { git, context } = input;
  const { projectRoot } = context;
  const { manifest, projectPath } = await checkoutOf(context.manifest, projectRoot);

  const folderUnasked =
    !Object.keys(manifest.repositories).length && manifest.workspaces.mode !== 'directory';

  return {
    manifest,
    projectPath,
    gitMissing:
      folderUnasked && (await FetchCheckoutRoot.execute({ git, path: projectRoot })) === null,
  };
}

// Whether the Compose project directory is in the repository the worktree is made of.
async function composeInside(input: Placed): Promise<boolean> {
  const { manifest, projectRoot } = input.context;
  const top = await canonical(checkoutAnchor(manifest, projectRoot, input.projectPath));
  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));

  return contains(top, directory);
}

// The other projects of the repository, from the ace.yaml files of the main checkout, refused when
// one has this project's id. A project alone at the top of its repository is the only one listed.
async function otherProjects(input: Placed): Promise<string[]> {
  const { git, context, projectPath } = input;
  const { manifest, projectRoot } = context;
  const top = checkoutAnchor(manifest, projectRoot, projectPath);
  const projects = await checkoutProjects(git, top);
  const own = resolve(top, projectPath);
  const others = projects.filter((project) => resolve(top, project.projectPath) !== own);
  const twin = others.find(({ projectId }) => projectId === manifest.project.id);

  if (twin) {
    reject({ id: 'project_id_shared', project: manifest.project.id, folder: twin.projectPath });
  }

  return others.map((project) => project.projectPath);
}

// The worktree of the project's own checkout that is already in the workspace folder: Git links it
// to this repository and it can be read.
async function existingWorktree(input: Placed, located: Located): Promise<Existing> {
  const { git, context } = input;
  const { manifest, projectRoot } = context;
  const { worktreeRoot } = located;
  const links = await worktreeLinks({ manifest, projectRoot, workspaceRoot: worktreeRoot });

  if (!links.some(({ broken }) => !broken)) {
    return null;
  }

  return {
    branch: await FetchCurrentBranch.execute({ git, path: worktreeRoot }),
    commit: await FetchCommit.execute({ git, path: worktreeRoot, revision: 'HEAD' }),
  };
}

// The worktree another project of the repository made: this one has not yet finished its own part
// of the workspace in it.
async function sharedWorktree(input: {
  existing: Existing;
  others: string[];
  located: Located;
}): Promise<Shared | null> {
  const { existing, others, located } = input;

  if (!existing || !others.length) {
    return null;
  }

  if (await lstat(join(located.workspaceRoot, '.ace', '.gitignore'))) {
    return null;
  }

  const folder = located.worktreeRoot;

  return existing.branch
    ? { folder, branch: existing.branch }
    : { folder, branch: null, commit: existing.commit };
}

// The worktree is made from the branch when it exists, here or on origin, else from the commit the
// main checkout is on. A worktree already there is on its branch, whatever was asked.
async function sourceCommit(input: Placed): Promise<{ branch: string; commit: string | null }> {
  const { git, context, name, branches, existing } = input;
  const { manifest, projectRoot } = context;

  if (existing) {
    return existing;
  }

  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const branch = branches[ownCheckoutKey] ?? `${manifest.workspaces.branchPrefix}${name}`;

  const commit =
    (await FetchCommit.execute({ git, path: directory, revision: `refs/heads/${branch}` })) ??
    (await FetchCommit.execute({
      git,
      path: directory,
      revision: `refs/remotes/origin/${branch}`,
    })) ??
    (await FetchCommit.execute({ git, path: directory, revision: 'HEAD' }));

  return { branch, commit };
}

// Refuses a commit without the project's folder, or a worktree already there without it: the
// workspace would have no project in it.
async function refuseMissingFolder(input: Placed, located: Located): Promise<void> {
  const { git, context, projectPath, existing } = input;
  const { manifest, projectRoot } = context;
  const top = checkoutAnchor(manifest, projectRoot, projectPath);
  const { branch, commit } = await sourceCommit(input);

  const present = existing
    ? (await Deno.stat(located.workspaceRoot).catch(onSystemError(null)))?.isDirectory
    : commit && (await FetchFolderExists.execute({ git, path: top, commit, folder: projectPath }));

  if (present) {
    return;
  }

  if (existing && !branch) {
    reject({
      id: 'workspace_project_folder_missing',
      reason: 'detached',
      worktree: located.worktreeRoot,
      commit: commit?.slice(0, 12) ?? null,
      folder: projectPath,
    });
  }

  reject({ id: 'workspace_project_folder_missing', branch, folder: projectPath });
}

// What the commit lacks. A missing ace.yaml is no refusal: the workspace then reads the main
// checkout's. The environment files are given from the top of the repository, where the worktree's
// copies are taken from.
async function lacking(input: Placed): Promise<Lacking> {
  const { git, context, projectPath } = input;
  const { manifest, projectRoot } = context;
  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const top = await canonical(checkoutAnchor(manifest, projectRoot, projectPath));
  const { commit } = await sourceCommit(input);

  const composeFiles = insideCheckout(directory, projectRoot, manifest.compose.files);
  const environmentFiles = await environmentFilesRead({ manifest, projectRoot, directory });
  const missing = await notInCommit({ git, directory, commit, files: environmentFiles });

  return {
    composeFiles: await notInCommit({ git, directory, commit, files: composeFiles }),
    environmentFiles: missing.map((file) => join(relative(top, directory), file)),
  };
}

// The folder the workspace goes in and the repositories in it, once the manifest's paths, the
// environment files to copy and the folder itself are found fit.
async function locate(input: Placed): Promise<Located> {
  const { context, name, projectPath } = input;
  const { manifest, projectRoot } = context;
  const worktreeRoot = join(await canonical(await workspacesRoot(manifest, projectRoot)), name);
  const workspaceRoot = join(worktreeRoot, projectPath);
  const anchor = checkoutAnchor(manifest, projectRoot, projectPath);
  await refuseOtherCheckout(input);

  const repositories: Repository[] = [];

  for (const [key, repository] of Object.entries(manifest.repositories)) {
    const workspacePath = await containedPath(worktreeRoot, repository.path);

    if (!workspacePath) {
      return reject('repository_path_invalid');
    }

    repositories.push({ key, primaryPath: resolve(anchor, repository.path), workspacePath });
  }

  for (const { key, primaryPath } of repositories) {
    for (const file of manifest.repositories[key].environmentFiles) {
      const source = join(primaryPath, file.source);

      if (file.workspaceSource === 'primary' && !(await lstat(source))) {
        return rejectWithWords('source_path_invalid', `${source} does not exist`);
      }
    }
  }

  await inspectFolder({ ...input, workspaceRoot, worktreeRoot, repositories });

  return { workspaceRoot, worktreeRoot, repositories };
}

// Refuses a name another checkout of the project has in the same workspaces folder, there or
// deleted by hand and still recorded by its Git.
async function refuseOtherCheckout({ context, name }: EnsureInput): Promise<void> {
  const others = await otherCheckouts(context);
  const checkout = others.workspaces.get(name);

  if (checkout) {
    reject({
      id: 'workspaces_folder_shared',
      checkout,
      folder: others.root,
      suggested: ownWorkspacesRoot(
        await gitConfigBase(context.manifest, context.projectRoot),
        others.root,
      ),
    });
  }
}

// Makes the folder: the worktrees and the files that go with them, the definition files and, last,
// Ace's own folder.
async function create(input: EnsureInput, loaded: Loaded): Promise<Ensured> {
  const { context } = input;
  const { manifest, projectRoot } = context;
  const { workspaceRoot, worktreeRoot, repositories } = loaded;

  await Deno.mkdir(worktreeRoot, { recursive: true });
  sayShared(input, loaded.shared);

  let added: GitRepository | undefined;

  for (const repository of repositories) {
    added = await addWorktree(input, repository);
  }

  const copies = await workspaceCopies({
    manifest,
    projectRoot,
    workspaceRoot,
    worktrees: repositories.map(({ workspacePath }) => workspacePath),
  });

  await giveDefinitions(input, copies);
  await writeAceFolder(input, loaded);

  return { workspaceRoot, ...(loaded.ownCheckout && added ? { start: startOf(added) } : {}) };
}

function sayShared({ name, notice = () => {} }: EnsureInput, shared?: Shared): void {
  if (!shared) {
    return;
  }

  notice({ id: 'workspace_worktree_shared', workspace: name, ...shared });
  recordChange('worktreeShared', shared);
}

function startOf({ branch, baseCommit, existing }: GitRepository): WorkspaceStart {
  return { branch, startCommit: baseCommit, startedFrom: existing ?? 'checkout' };
}

// The files no worktree provides: links the definition files where it can, and says when it could
// not; copies the rest.
async function giveDefinitions(input: EnsureInput, copies: CopiedFile[]): Promise<void> {
  const { name, notice = () => {} } = input;
  let refused = false;

  for (const { source, destination, link } of copies) {
    if (await lstat(source)) {
      if (link) {
        refused = (await linkIfMissing(source, destination)) === 'copied' || refused;
      } else {
        await copyIfMissing(source, destination);
      }
    }
  }

  if (refused) {
    notice({ id: 'definition_files_copied', workspace: name });
  }
}

// The worktree of a repository, unless it is there, and the environment files copied into it.
async function addWorktree(
  input: EnsureInput,
  repository: Repository,
): Promise<GitRepository | undefined> {
  const { git, context, name, branches, notice = () => {} } = input;
  const { manifest } = context;
  const { key, primaryPath, workspacePath } = repository;
  let added: GitRepository | undefined;

  if (!(await lstat(join(workspacePath, '.git')))) {
    const branch = branches[key] ?? `${manifest.workspaces.branchPrefix}${name}`;
    const baseRef = manifest.repositories[key].baseRef ?? '';

    // Git refuses a path it still records a deleted worktree at, so making one has it forget
    // every worktree whose folder is gone.
    const recorded = await ListRecordedWorktrees.execute({ checkout: primaryPath });

    added = await AddWorktree.execute({ git, primaryPath, workspacePath, branch, baseRef });
    notice({ id: 'workspace_branch_checked_out', branch, folder: workspacePath });
    recordChange('branchesCheckedOut', { branch, folder: workspacePath });
    await sayForgotten(primaryPath, recorded, notice);
  }

  for (const file of manifest.repositories[key].environmentFiles) {
    await copyIfMissing(
      join(file.workspaceSource === 'primary' ? primaryPath : workspacePath, file.source),
      join(workspacePath, file.destination),
    );
  }

  return added;
}

async function sayForgotten(
  repository: string,
  before: string[],
  notice: NoticeSink,
): Promise<void> {
  const after = new Set(await ListRecordedWorktrees.execute({ checkout: repository }));

  for (const folder of before.filter((recorded) => !after.has(recorded))) {
    notice({ id: 'worktree_forgotten', folder });
    recordChange('worktreesForgotten', { folder });
  }
}

// The `.ace` folder, which Git ignores, and in a workspace with no worktree the marker that makes
// the folder a workspace.
async function writeAceFolder(input: EnsureInput, loaded: Located): Promise<void> {
  const { context, name } = input;
  const { manifest, projectRoot } = context;
  const { workspaceRoot, repositories } = loaded;

  // Only known once the worktrees are checked out: one of them can bring the `.ace` folder.
  if (!(await markerFolderSafe(workspaceRoot))) {
    reject('source_path_invalid');
  }

  const markerDirectory = join(workspaceRoot, '.ace');
  const markerFile = join(markerDirectory, 'workspace.json');

  await Deno.mkdir(markerDirectory, { recursive: true });
  await Deno.writeTextFile(join(markerDirectory, '.gitignore'), '*\n');

  // An existing marker is never rewritten; `inspectFolder` already proved it is this one's.
  if (!repositories.length && !(await lstat(markerFile))) {
    const marker = {
      schemaVersion: 1,
      project: manifest.project.id,
      workspace: name,
      primaryRoot: projectRoot,
    };

    const staged = join(markerDirectory, `workspace.json.${crypto.randomUUID()}.tmp`);
    await Deno.writeTextFile(staged, `${JSON.stringify(marker, null, 2)}\n`);
    await Deno.rename(staged, markerFile);
  }
}

// Refuses a folder that is another workspace's or holds anything Ace did not put there.
async function inspectFolder(input: InspectInput): Promise<void> {
  const { git, context, name, workspaceRoot, worktreeRoot, repositories } = input;
  const { manifest, projectRoot } = context;
  const found = await lstat(worktreeRoot);

  if (!found) {
    return;
  }

  if (found.isSymlink) {
    reject('source_path_invalid');
  }

  if (!found.isDirectory) {
    reject('workspace_path_exists');
  }

  // A folder Git already links to this project is this workspace, whatever else it holds.
  if ((await worktreeLinks({ manifest, projectRoot, workspaceRoot: worktreeRoot })).length) {
    return;
  }

  await refuseOtherRepository(repositories);

  const marker = await readWorkspaceMarker(worktreeRoot);

  if (marker) {
    const mine =
      marker.project === manifest.project.id &&
      marker.workspace === name &&
      (await canonical(marker.primaryRoot)) === (await canonical(projectRoot));

    if (!mine) {
      rejectWithWords(
        'workspace_owned_elsewhere',
        `The workspace belongs to ${marker.primaryRoot}`,
      );
    }

    return;
  }

  const worktrees: string[] = [];

  for (const { primaryPath, workspacePath } of repositories) {
    if ((await registeredWorktrees(git, primaryPath)).includes(workspacePath)) {
      worktrees.push(workspacePath);
    }
  }

  const foreign = await foreignContents({
    workspaceRoot: worktreeRoot,
    projectDirectory: resolve(projectRoot, manifest.compose.projectDirectory),
    worktrees,
    copies: await workspaceCopies({ manifest, projectRoot, workspaceRoot, worktrees }),
    identical: false,
  });

  if (foreign.length) {
    rejectWithWords('workspace_path_exists', foreign.join('\n'));
  }
}

// Refuses a folder holding the worktree of another repository: a second clone's workspace.
async function refuseOtherRepository(repositories: Repository[]): Promise<void> {
  for (const { primaryPath, workspacePath } of repositories) {
    const [owner] = await ListCheckoutsBehind.execute({ folder: workspacePath });
    const ours = owner ? await ListCheckoutsBehind.execute({ folder: primaryPath }) : [];

    if (owner && owner !== (await canonical(primaryPath)) && !ours.includes(owner)) {
      rejectWithWords('workspace_owned_elsewhere', `The workspace belongs to ${owner}`);
    }
  }
}

function inputErrors({ context, name, branches }: EnsureInput): string[] {
  const errors: string[] = [];

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(name).success) {
    errors.push('workspace_name_invalid');
  }

  if (Object.keys(branches).some((key) => !context.manifest.repositories[key])) {
    errors.push('repository_unknown');
  }

  return errors;
}

// A refusal of the system while the workspace is checked or made is a rejection, not a defect.
async function refusingSystemErrors<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) {
      return reject('permission_required');
    }

    if (isSystemError(error)) {
      return rejectWithWords('workspace_creation_failed', error.message);
    }

    throw error;
  }
}

// The worktrees Git lists for a repository; none when Git cannot say.
async function registeredWorktrees(git: Git, primaryPath: string): Promise<string[]> {
  try {
    return await ListWorktrees.execute({ git, repository: primaryPath });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return [];
  }
}

// Refuses to write the marker through a link: a checked-out `.ace` could point anywhere.
async function markerFolderSafe(workspaceRoot: string): Promise<boolean> {
  const folder = join(workspaceRoot, '.ace');
  const found = await lstat(folder);

  if (found && !found.isDirectory) {
    return false;
  }

  for (const file of ['.gitignore', 'workspace.json']) {
    if ((await lstat(join(folder, file)))?.isSymlink) {
      return false;
    }
  }

  return true;
}
