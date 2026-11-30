import { join, resolve } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { isSystemError } from '@/core/systemError.ts';
import type { Git } from '@/infrastructure/git.ts';
import { canonical, containedPath } from '@/infrastructure/paths.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { copyIfMissing, lstat, markerFolderSafe } from '@/workspaces/lib/folderFiles.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';
import { definitionCopies } from '@/projects/definitionFiles.ts';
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

// What the validation found: the folder of the workspace and where each repository goes in it.
type Loaded = { workspaceRoot: string; repositories: Repository[] };

type InspectInput = EnsureInput & Loaded;

/**
 * Workspaces.Ensure: creates the named workspace folder next to the project: a Git worktree per
 * declared repository, the definition files no worktree provides and, last, the marker that makes
 * the folder a workspace. An existing folder is only used when it is empty, already this
 * workspace's, or what an interrupted creation of it left; every step skips what already exists,
 * so an interrupted run is finished by running it again.
 *
 * @returns The folder of the workspace.
 * @error `workspace_name_invalid`: the name is not one a workspace can have.
 * @error `repository_unknown`: a branch was given for a repository the project does not declare.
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
  const errors = inputErrors(input);

  if (errors.length) {
    return reject(...errors);
  }

  return refusingSystemErrors(locate(input));
}

async function process(input: EnsureInput, loaded: Loaded): Promise<{ workspaceRoot: string }> {
  return refusingSystemErrors(create(input, loaded));
}

// The folder the workspace goes in and the repositories in it, once the manifest's paths, the
// environment files to copy and the folder itself are found fit.
async function locate(input: EnsureInput): Promise<Loaded> {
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
async function create(input: EnsureInput, loaded: Loaded): Promise<{ workspaceRoot: string }> {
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
