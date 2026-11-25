import { dirname, join, resolve } from '@std/path';
import { operation, reject, unwrap } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
import type { Trace } from '@/core/trace.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { canonical, containedPath } from '@/infrastructure/paths.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { rejectWithWords } from '@/workspaces/refusal.ts';
import { definitionCopies } from '@/projects/definition-files.ts';
import { readWorkspaceMarker, WorkspaceMarkerSchema, workspacesRoot } from '@/projects/marker.ts';

type EnsureInput = {
  // The project the workspace belongs to, derived from the current directory.
  context: Pick<DerivedContext, 'manifest' | 'projectRoot'>;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
};

type Repository = { key: string; primaryPath: string; workspacePath: string };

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
export function createEnsure({
  runner,
  signal,
  trace,
}: {
  runner: ProcessRunner;
  signal: AbortSignal;
  trace: Trace;
}) {
  const git = createGit({ runner, signal });

  return operation({
    name: 'Workspaces.Ensure',
    trace,
    validate,

    process({ context, name, branches }: EnsureInput, { workspaceRoot, repositories }) {
      const { manifest, projectRoot } = context;

      return refusingSystemErrors(async () => {
        await Deno.mkdir(workspaceRoot, { recursive: true });

        for (const { key, primaryPath, workspacePath } of repositories) {
          if (!(await lstat(join(workspacePath, '.git')))) {
            unwrap(
              await git.worktree({
                primaryPath,
                workspacePath,
                branch: branches[key] ?? `${manifest.workspaces.branchPrefix}${name}`,
                baseRef: manifest.repositories[key].baseRef ?? '',
              }),
            );
          }

          for (const file of manifest.repositories[key].environmentFiles) {
            await copyIfMissing(
              join(file.workspaceSource === 'primary' ? primaryPath : workspacePath, file.source),
              join(workspacePath, file.destination),
            );
          }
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

        // Only known once the worktrees are checked out: one of them can bring the `.ace` folder.
        if (!(await markerFolderSafe(workspaceRoot))) {
          return reject('source_path_invalid');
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

        return { workspaceRoot };
      });
    },
  });

  // Everything that can refuse is checked here, before the first change.
  function validate(input: EnsureInput) {
    const { context, name } = input;
    const { manifest, projectRoot } = context;
    const errors = inputErrors(input);

    if (errors.length) {
      return reject(...errors);
    }

    return refusingSystemErrors(async () => {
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
    });
  }

  // Refuses a folder that is another workspace's or holds anything Ace did not put there.
  async function inspectFolder({
    context,
    name,
    workspaceRoot,
    repositories,
  }: EnsureInput & {
    workspaceRoot: string;
    repositories: Repository[];
  }): Promise<void> {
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
      const registered = await git.worktrees(primaryPath);

      if (registered.success && registered.data.includes(workspacePath)) {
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
async function refusingSystemErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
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

async function lstat(path: string): Promise<Deno.FileInfo | null> {
  try {
    return await Deno.lstat(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

async function copyIfMissing(from: string, to: string): Promise<boolean> {
  if (await lstat(to)) {
    return false;
  }

  await Deno.mkdir(dirname(to), { recursive: true });
  await Deno.copyFile(from, to);

  return true;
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
