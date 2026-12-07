import { join, resolve } from '@std/path';
import { operation, Rejection } from '@/core/operation.ts';
import type { Git } from '@/infrastructure/git.ts';
import { canonical, containedPath } from '@/infrastructure/paths.ts';
import { type CopiedFile, definitionCopies } from '@/projects/definitionFiles.ts';
import { Resolve, type ResolveOutput } from '@/projects/operations/resolve.ts';
import { usesOwnCheckout } from '@/projects/ownCheckout.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { environmentFilesRead, isFile, notInCommit } from '@/workspaces/lib/environmentCopies.ts';
import { copyIfMissing, lstat } from '@/workspaces/lib/folderFiles.ts';

type RestoreInput = {
  git: Git;
  // The workspace as selected: its name, its folder and the folder of the main checkout.
  context: Pick<ResolveOutput, 'workspaceName' | 'workspaceRoot' | 'projectRoot'>;
};

// The main checkout's project and the folder of the workspace that gets the copies.
type Sources = { main: ResolveOutput; workspaceRoot: string };

/**
 * Workspaces.RestoreCopies: copies again the environment files a named workspace was given and
 * lacks, from the same sources as `Workspaces.Ensure`. A copy that is there is never overwritten.
 * With no main checkout to read, or in `default`, there is nothing to restore.
 *
 * @returns The files copied.
 * @error Git's own refusals (`git_failed`, `process_unavailable`) pass through.
 */
export const RestoreCopies = operation({
  name: 'Workspaces.RestoreCopies',
  validate,
  process,
});

async function validate({ git, context }: RestoreInput): Promise<CopiedFile[]> {
  const { workspaceName, workspaceRoot, projectRoot } = context;
  const main = workspaceName === 'default' ? null : await mainProject(projectRoot);

  if (!main) {
    return [];
  }

  const sources = { main, workspaceRoot };

  const inWorktrees = usesOwnCheckout(main.manifest)
    ? await ownCheckoutCopies(git, sources)
    : await repositoryCopies(sources);

  return [...inWorktrees, ...(await folderCopies(sources))];
}

async function process(
  _input: RestoreInput,
  copies: Awaited<ReturnType<typeof validate>>,
): Promise<{ restored: string[] }> {
  const restored: string[] = [];

  for (const { source, destination } of copies) {
    if (await copyIfMissing(source, destination)) {
      restored.push(destination);
    }
  }

  return { restored };
}

// A workspace has its own definition and must still stop when the main checkout is gone or its
// ace.yaml cannot be used. A moved checkout's old path may lead up to another project's ace.yaml,
// which is not the one the copies came from.
async function mainProject(projectRoot: string): Promise<ResolveOutput | null> {
  try {
    const main = await Resolve.execute({ directory: projectRoot });

    return main.workspaceRoot === (await canonical(projectRoot)) ? main : null;
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

// Those of the project's own checkout that the workspace lacks and its commit does not hold.
async function ownCheckoutCopies(git: Git, sources: Sources): Promise<CopiedFile[]> {
  const { main, workspaceRoot } = sources;
  const { manifest, projectRoot } = main;

  if (!(await lstat(join(workspaceRoot, '.git')))) {
    return [];
  }

  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const lacked: string[] = [];

  for (const file of await environmentFilesRead({ manifest, projectRoot, directory })) {
    if (!(await lstat(join(workspaceRoot, file)))) {
      lacked.push(file);
    }
  }

  // Git is asked only when something is missing.
  const files = lacked.length
    ? await notInCommit({
        git,
        directory,
        commit: await git.commitOf(workspaceRoot, 'HEAD'),
        files: lacked,
      })
    : [];

  return files.map((file) => ({
    source: join(directory, file),
    destination: join(workspaceRoot, file),
  }));
}

// The environment files of the declared repositories that have a worktree in the workspace.
async function repositoryCopies({ main, workspaceRoot }: Sources): Promise<CopiedFile[]> {
  const { manifest, projectRoot } = main;
  const copies: CopiedFile[] = [];

  for (const { repository, workspacePath } of await worktreesOf(main, workspaceRoot)) {
    const primaryPath = resolve(projectRoot, manifest.compose.projectDirectory, repository.path);

    for (const file of repository.environmentFiles) {
      const from = file.workspaceSource === 'primary' ? primaryPath : workspacePath;
      const source = join(from, file.source);

      if (await isFile(source)) {
        copies.push({ source, destination: join(workspacePath, file.destination) });
      }
    }
  }

  return copies;
}

// The repositories that have a worktree in the workspace.
async function worktreesOf({ manifest }: ResolveOutput, workspaceRoot: string) {
  const found: { repository: Manifest['repositories'][string]; workspacePath: string }[] = [];

  for (const repository of Object.values(manifest.repositories)) {
    const workspacePath = await containedPath(workspaceRoot, repository.path);

    if (workspacePath && (await lstat(join(workspacePath, '.git')))) {
      found.push({ repository, workspacePath });
    }
  }

  return found;
}

// The `compose.environmentFiles` no worktree provides, as a folder workspace has them.
async function folderCopies({ main, workspaceRoot }: Sources): Promise<CopiedFile[]> {
  const { manifest, projectRoot } = main;
  const found = await worktreesOf(main, workspaceRoot);
  const worktrees = found.map(({ workspacePath }) => workspacePath);

  const environmentFiles = new Set(
    manifest.compose.environmentFiles.map((file) => resolve(projectRoot, file)),
  );

  const copies: CopiedFile[] = [];

  for (const copy of definitionCopies({ manifest, projectRoot, workspaceRoot, worktrees })) {
    if (environmentFiles.has(copy.source) && (await isFile(copy.source))) {
      copies.push(copy);
    }
  }

  return copies;
}
