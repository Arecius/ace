import { recordChange } from '@/core/changes.ts';
import { join, resolve } from '@std/path';
import { operation, Rejection } from '@/core/operation.ts';
import type { Git } from '@/git/lib/client.ts';
import { FetchCommit } from '@/git/operations/fetchCommit.ts';
import { copyIfMissing, linkIfMissing } from '@/infrastructure/fileCopies.ts';
import { canonical, containedPath, isFile, lstat } from '@/infrastructure/paths.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { CopiedFile } from '@/workspaces/lib/definitionCopies.ts';
import {
  Resolve,
  type ResolvedWorkspace,
  type ResolveOutput,
} from '@/projects/operations/resolve.ts';
import { checkoutAnchor, usesOwnCheckout } from '@/projects/lib/ownCheckout.ts';
import { worktreeTop } from '@/projects/queries/worktreeTop.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { environmentFilesRead } from '@/workspaces/queries/environmentFilesRead.ts';
import { notInCommit } from '@/workspaces/queries/notInCommit.ts';
import { workspaceCopies } from '@/workspaces/queries/workspaceCopies.ts';

type RestoreInput = {
  git: Git;
  // The workspace as selected: its name, its folder and the folder of the main checkout.
  context: Pick<ResolveOutput, 'workspaceName' | 'workspaceRoot' | 'projectRoot'>;
  notice?: NoticeSink;
};

// The main checkout's project and the folder of the workspace that gets the copies.
// `workspaceRoot` is the project's folder in the workspace, `worktreeRoot` the workspace's.
type Sources = { main: ResolvedWorkspace; workspaceRoot: string; worktreeRoot: string };

/**
 * Workspaces.RestoreCopies: gives a named workspace what it lacks of what `Workspaces.Ensure` would
 * give it: environment files are copied again, and the Compose files no worktree provides are
 * linked (copied where the system makes no links), those ace.yaml started naming since included.
 * What is there is never overwritten. With no main checkout to read, or in `default`, there is
 * nothing to give.
 *
 * @returns The environment files copied (`restored`) and the Compose files given (`defined`).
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

  const worktreeRoot = await worktreeTop(workspaceRoot, main.projectPath, workspaceName);
  const sources = { main, workspaceRoot, worktreeRoot };

  const inWorktrees = usesOwnCheckout(main.manifest)
    ? await ownCheckoutCopies(git, sources)
    : await repositoryCopies(sources);

  return [...inWorktrees, ...(await folderCopies(sources))];
}

async function process(
  { context, notice = () => {} }: RestoreInput,
  copies: Awaited<ReturnType<typeof validate>>,
): Promise<{ restored: string[]; defined: string[] }> {
  const restored: string[] = [];
  const defined: string[] = [];
  let refused = false;

  for (const { source, destination, link } of copies) {
    if (link) {
      const given = await linkIfMissing(source, destination);

      if (given) {
        defined.push(destination);
        refused ||= given === 'copied';
      }
    } else if (await copyIfMissing(source, destination)) {
      restored.push(destination);
    }
  }

  const given = [...defined, ...restored];

  if (given.length) {
    notice({ id: 'workspace_files_added', workspace: context.workspaceName, files: given });
  }

  for (const path of given) {
    recordChange('workspaceFiles', { workspace: context.workspaceName, path });
  }

  if (refused) {
    notice({ id: 'definition_files_copied', workspace: context.workspaceName });
  }

  return { restored, defined };
}

// A workspace has its own definition and must still stop when the main checkout is gone or its
// ace.yaml cannot be used. A moved checkout's old path may lead up to another project's ace.yaml,
// which is not the one the copies came from.
async function mainProject(projectRoot: string): Promise<ResolvedWorkspace | null> {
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
  const { main, workspaceRoot, worktreeRoot } = sources;
  const { manifest, projectRoot } = main;

  if (!(await lstat(join(worktreeRoot, '.git')))) {
    return [];
  }

  const directory = await canonical(resolve(projectRoot, manifest.compose.projectDirectory));
  const composeFolder = resolve(workspaceRoot, manifest.compose.projectDirectory);
  const lacked: string[] = [];

  for (const file of await environmentFilesRead({ manifest, projectRoot, directory })) {
    if (!(await lstat(join(composeFolder, file)))) {
      lacked.push(file);
    }
  }

  // Git is asked only when something is missing.
  const files = lacked.length
    ? await notInCommit({
        git,
        directory,
        commit: await FetchCommit.execute({ git, path: workspaceRoot, revision: 'HEAD' }),
        files: lacked,
      })
    : [];

  return files.map((file) => ({
    source: join(directory, file),
    destination: join(composeFolder, file),
  }));
}

// The environment files of the declared repositories that have a worktree in the workspace.
async function repositoryCopies({ main, worktreeRoot }: Sources): Promise<CopiedFile[]> {
  const { manifest, projectRoot, projectPath } = main;
  const anchor = checkoutAnchor(manifest, projectRoot, projectPath);
  const copies: CopiedFile[] = [];

  for (const { repository, workspacePath } of await worktreesOf(main, worktreeRoot)) {
    const primaryPath = resolve(anchor, repository.path);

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
async function worktreesOf({ manifest }: ResolveOutput, worktreeRoot: string) {
  const found: { repository: Manifest['repositories'][string]; workspacePath: string }[] = [];

  for (const repository of Object.values(manifest.repositories)) {
    const workspacePath = await containedPath(worktreeRoot, repository.path);

    if (workspacePath && (await lstat(join(workspacePath, '.git')))) {
      found.push({ repository, workspacePath });
    }
  }

  return found;
}

// The files no worktree provides, as `workspaceCopies` says a workspace has them. Not ace.yaml: a
// workspace without one reads the main checkout's.
async function folderCopies({ main, workspaceRoot, worktreeRoot }: Sources): Promise<CopiedFile[]> {
  const { manifest, projectRoot } = main;
  const found = await worktreesOf(main, worktreeRoot);
  const worktrees = found.map(({ workspacePath }) => workspacePath);
  const definition = resolve(projectRoot, 'ace.yaml');
  const copies: CopiedFile[] = [];

  for (const copy of await workspaceCopies({ manifest, projectRoot, workspaceRoot, worktrees })) {
    if (copy.source !== definition && (await isFile(copy.source))) {
      copies.push(copy);
    }
  }

  return copies;
}
