import { isAbsolute, join, relative, resolve } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { isSystemError, onSystemError } from '@/core/systemError.ts';
import type { Git } from '@/infrastructure/git.ts';
import { canonical, containedPath } from '@/infrastructure/paths.ts';
import type { Manifest } from '@/projects/schemas.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { copyIfMissing, lstat, markerFolderSafe } from '@/workspaces/lib/folderFiles.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';
import {
  composeSource,
  environmentCandidates,
  hasServices,
  readCompose,
} from '@/projects/composeFile.ts';
import { definitionCopies } from '@/projects/definitionFiles.ts';
import {
  ownCheckoutAt,
  ownCheckoutKey,
  usesOwnCheckout,
  withOwnCheckoutCopies,
} from '@/projects/ownCheckout.ts';
import { readWorkspaceMarker, WorkspaceMarkerSchema, workspacesRoot } from '@/projects/marker.ts';

export type EnsureInput = {
  git: Git;
  // The project the workspace belongs to, derived from the current directory.
  context: Pick<DerivedContext, 'manifest' | 'projectRoot'>;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
};

type Repository = { key: string; primaryPath: string; workspacePath: string };

// The folder of the workspace and where each repository goes in it.
type Located = { workspaceRoot: string; repositories: Repository[] };

// What the validation found: that, and the manifest the workspace is made from.
type Loaded = Located & { manifest: Manifest };

type InspectInput = EnsureInput & Located;

// `gitMissing`: the workspace needs a worktree and the project is in no Git repository.
type Chosen = { manifest: Manifest; gitMissing: boolean };

// What the commit a worktree of the project's own checkout is made from lacks: the Compose files,
// which must be committed, and the environment files to copy from the main checkout.
type Lacking = { composeFiles: string[]; environmentFiles: string[] };

/**
 * Workspaces.Ensure: creates the named workspace folder next to the project: a Git worktree per
 * declared repository, the definition files no worktree provides and, last, the marker that makes
 * the folder a workspace. A project that declares no repository gets a worktree of its own
 * checkout, unless `workspaces.mode` is `directory` or it lies below the top of its repository:
 * those get a folder with the definition files. An existing folder is only used when it is empty,
 * already this workspace's, or what an interrupted creation of it left; every step skips what
 * already exists, so an interrupted run is finished by running it again.
 *
 * @returns The folder of the workspace.
 * @error `workspace_name_invalid`: the name is not one a workspace can have.
 * @error `repository_unknown`: a branch was given for a repository the project does not declare.
 * @error `workspace_git_required`: no repository is declared, `workspaces.mode` is not
 *   `directory` and the project is in no Git repository.
 * @error `workspace_commit_required`: the commit the project's own checkout would be made from
 *   lacks a Compose file; the details list them. Environment files it lacks are copied instead.
 * @error `repository_path_invalid`: a declared repository would land outside the workspace folder.
 * @error `source_path_invalid`: an environment file to copy from the project is missing, the
 *   workspace folder is a link, or the marker would be written through a link.
 * @error `workspace_path_exists`: the path is not a folder, or holds what Ace did not put there.
 * @error `workspace_owned_elsewhere`: the folder is the workspace of another project or checkout.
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
  const { manifest, gitMissing } = await refusingSystemErrors(workspaceManifest(input));
  const asked = withManifest(input, manifest);
  const errors = inputErrors(asked);

  if (errors.length) {
    return reject(...errors);
  }

  if (gitMissing) {
    return reject('workspace_git_required');
  }

  const located = await refusingSystemErrors(locate(asked));

  if (!usesOwnCheckout(manifest)) {
    return { ...located, manifest };
  }

  const { composeFiles, environmentFiles } = await refusingSystemErrors(lacking(asked));

  if (composeFiles.length) {
    return rejectWithWords('workspace_commit_required', composeFiles.join('\n'));
  }

  return { ...located, manifest: withOwnCheckoutCopies(manifest, environmentFiles) };
}

async function process(input: EnsureInput, loaded: Loaded): Promise<{ workspaceRoot: string }> {
  return refusingSystemErrors(create(withManifest(input, loaded.manifest), loaded));
}

function withManifest(input: EnsureInput, manifest: Manifest): EnsureInput {
  return { ...input, context: { ...input.context, manifest } };
}

// The manifest the workspace is made from, by the rule of `default`: a project that declares no
// repository is its own checkout there too. Below the top of a repository it is not, and gets a
// folder; in no repository it can only have the folder it must ask for.
async function workspaceManifest(input: EnsureInput): Promise<Chosen> {
  const { git, context } = input;
  const { projectRoot } = context;

  const directory = await canonical(
    resolve(projectRoot, context.manifest.compose.projectDirectory),
  );

  const manifest = await ownCheckoutAt(context.manifest, projectRoot);

  const folderUnasked =
    !Object.keys(manifest.repositories).length && manifest.workspaces.mode !== 'directory';

  return { manifest, gitMissing: folderUnasked && (await git.checkoutTop(directory)) === null };
}

// The worktree is made from the branch when it exists, here or on origin, else from the commit the
// main checkout is on. The environment files are those Compose reads: `.env`, the `env_file`
// entries of the services `ace up` starts and the ones `compose.environmentFiles` names. A missing
// ace.yaml is no refusal: the workspace then reads the main checkout's.
async function lacking(input: EnsureInput): Promise<Lacking> {
  const { git, context, name, branches } = input;
  const { manifest, projectRoot } = context;
  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const branch = branches[ownCheckoutKey] ?? `${manifest.workspaces.branchPrefix}${name}`;

  const commit =
    (await git.commitOf(directory, `refs/heads/${branch}`)) ??
    (await git.commitOf(directory, `refs/remotes/origin/${branch}`)) ??
    (await git.commitOf(directory, 'HEAD'));

  const inCheckout = (files: string[]) =>
    files
      .map((file) => relative(directory, resolve(projectRoot, file)))
      .filter((file) => !isAbsolute(file) && !file.startsWith('..'));

  const environmentFiles: string[] = [];

  const read = [
    ...(await serviceEnvironmentFiles(manifest, projectRoot)),
    ...inCheckout(manifest.compose.environmentFiles),
  ];

  for (const file of new Set(read)) {
    if ((await Deno.stat(join(directory, file)).catch(onSystemError(null)))?.isFile) {
      environmentFiles.push(file);
    }
  }

  return {
    composeFiles: await notInCommit(git, directory, commit, inCheckout(manifest.compose.files)),
    environmentFiles: await notInCommit(git, directory, commit, environmentFiles),
  };
}

// `.env` and the `env_file` entries, as the main checkout's Compose files write them. A file that
// cannot be read as Compose names none: Compose reports what it misses when it runs.
async function serviceEnvironmentFiles(manifest: Manifest, projectRoot: string): Promise<string[]> {
  const { files, profiles } = manifest.compose;

  const sources = await Promise.all(
    files.map(async (file) =>
      composeSource(
        file,
        await Deno.readTextFile(resolve(projectRoot, file)).catch(onSystemError('')),
      ),
    ),
  );

  const contents = readCompose(sources.filter(hasServices));

  return contents
    ? environmentCandidates(contents, { profiles, services: manifest.defaults.services })
    : [];
}

// The files a commit does not hold; all of them when there is no commit.
async function notInCommit(
  git: Git,
  directory: string,
  commit: string | null,
  files: string[],
): Promise<string[]> {
  const missing: string[] = [];

  for (const file of files) {
    if (!commit || !(await git.fileMode(directory, commit, file))) {
      missing.push(file);
    }
  }

  return missing;
}

// The folder the workspace goes in and the repositories in it, once the manifest's paths, the
// environment files to copy and the folder itself are found fit.
async function locate(input: EnsureInput): Promise<Located> {
  const { context, name } = input;
  const { manifest, projectRoot } = context;
  const workspaceRoot = join(await canonical(workspacesRoot(manifest, projectRoot)), name);
  const repositories: Repository[] = [];

  for (const [key, repository] of Object.entries(manifest.repositories)) {
    const workspacePath = await containedPath(workspaceRoot, repository.path);

    if (!workspacePath) {
      return reject('repository_path_invalid');
    }

    repositories.push({
      key,
      primaryPath: resolve(projectRoot, manifest.compose.projectDirectory, repository.path),
      workspacePath,
    });
  }

  for (const { key, primaryPath } of repositories) {
    for (const file of manifest.repositories[key].environmentFiles) {
      const source = join(primaryPath, file.source);

      if (file.workspaceSource === 'primary' && !(await lstat(source))) {
        return rejectWithWords('source_path_invalid', `${source} does not exist`);
      }
    }
  }

  await inspectFolder({ ...input, workspaceRoot, repositories });

  return { workspaceRoot, repositories };
}

// Makes the folder: the worktrees and the files that go with them, the definition files and, last,
// the marker.
async function create(input: EnsureInput, loaded: Located): Promise<{ workspaceRoot: string }> {
  const { context } = input;
  const { manifest, projectRoot } = context;
  const { workspaceRoot, repositories } = loaded;

  await Deno.mkdir(workspaceRoot, { recursive: true });

  for (const repository of repositories) {
    await addWorktree(input, repository);
  }

  const copies = definitionCopies({
    manifest,
    projectRoot,
    workspaceRoot,
    worktrees: repositories.map(({ workspacePath }) => workspacePath),
  });

  for (const { source, destination } of copies) {
    if (await lstat(source)) {
      await copyIfMissing(source, destination);
    }
  }

  await writeMarker(input, workspaceRoot);

  return { workspaceRoot };
}

// The worktree of a repository, unless it is there, and the environment files copied into it.
async function addWorktree(input: EnsureInput, repository: Repository): Promise<void> {
  const { git, context, name, branches } = input;
  const { manifest } = context;
  const { key, primaryPath, workspacePath } = repository;

  if (!(await lstat(join(workspacePath, '.git')))) {
    await git.worktree({
      primaryPath,
      workspacePath,
      branch: branches[key] ?? `${manifest.workspaces.branchPrefix}${name}`,
      baseRef: manifest.repositories[key].baseRef ?? '',
    });
  }

  for (const file of manifest.repositories[key].environmentFiles) {
    await copyIfMissing(
      join(file.workspaceSource === 'primary' ? primaryPath : workspacePath, file.source),
      join(workspacePath, file.destination),
    );
  }
}

// The `.ace` folder and the marker that makes the workspace folder a workspace.
async function writeMarker(input: EnsureInput, workspaceRoot: string): Promise<void> {
  const { context, name } = input;
  const { manifest, projectRoot } = context;

  // Only known once the worktrees are checked out: one of them can bring the `.ace` folder.
  if (!(await markerFolderSafe(workspaceRoot))) {
    reject('source_path_invalid');
  }

  const markerDirectory = join(workspaceRoot, '.ace');
  const markerFile = join(markerDirectory, 'workspace.json');

  await Deno.mkdir(markerDirectory, { recursive: true });
  await Deno.writeTextFile(join(markerDirectory, '.gitignore'), '*\n');

  // An existing marker is never rewritten; `inspectFolder` already proved it is this one's.
  if (!(await lstat(markerFile))) {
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
  const { git, context, name, workspaceRoot, repositories } = input;
  const { manifest, projectRoot } = context;
  const found = await lstat(workspaceRoot);

  if (!found) {
    return;
  }

  if (found.isSymlink) {
    reject('source_path_invalid');
  }

  if (!found.isDirectory) {
    reject('workspace_path_exists');
  }

  const marker = await readWorkspaceMarker(workspaceRoot);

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
    workspaceRoot,
    worktrees,
    copies: definitionCopies({ manifest, projectRoot, workspaceRoot, worktrees }),
    identical: false,
  });

  if (foreign.length) {
    rejectWithWords('workspace_path_exists', foreign.join('\n'));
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
    return await git.worktrees(primaryPath);
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return [];
  }
}
