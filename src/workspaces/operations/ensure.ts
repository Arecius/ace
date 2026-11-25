import { dirname, join, resolve } from '@std/path';
import { attempt, fail, failWithDetails, type OperationResult, succeed } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { canonical, containedPath } from '@/infrastructure/paths.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { foreignContents } from '@/workspaces/contents.ts';
import { definitionCopies } from '@/projects/definition-files.ts';
import { readWorkspaceMarker, WorkspaceMarkerSchema, workspacesRoot } from '@/projects/marker.ts';

type EnsureInput = {
  // The project the workspace belongs to, derived from the current directory.
  context: Pick<DerivedContext, 'manifest' | 'projectRoot'>;
  name: string;
  // Branch per repository key; the default is `<branchPrefix><name>`.
  branches: Record<string, string>;
};

type EnsureOutput = { workspaceRoot: string };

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

function validate({ context, name, branches }: EnsureInput): string[] {
  const errors: string[] = [];

  if (!WorkspaceMarkerSchema.shape.workspace.safeParse(name).success) {
    errors.push('workspace_name_invalid');
  }

  if (Object.keys(branches).some((key) => !context.manifest.repositories[key])) {
    errors.push('repository_unknown');
  }

  return errors;
}

async function copyIfMissing(from: string, to: string): Promise<boolean> {
  if (await lstat(to)) {
    return false;
  }

  await Deno.mkdir(dirname(to), { recursive: true });
  await Deno.copyFile(from, to);

  return true;
}

// Creates the named workspace folder next to the project: a Git worktree per declared repository,
// the definition files no worktree provides and, last, the marker that makes the folder a
// workspace. An existing folder is only used when it is empty, already this workspace's, or what
// an interrupted creation of it left; every step skips what already exists, so an interrupted run
// is finished by running it again.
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

  type Repository = { key: string; primaryPath: string; workspacePath: string };

  // Refuses a folder that is another workspace's or holds anything Ace did not put there.
  async function inspectFolder({
    context,
    name,
    workspaceRoot,
    repositories,
  }: EnsureInput & {
    workspaceRoot: string;
    repositories: Repository[];
  }): Promise<OperationResult<void>> {
    const { manifest, projectRoot } = context;
    const found = await lstat(workspaceRoot);

    if (!found) {
      return succeed(undefined);
    }

    if (found.isSymlink) {
      return fail('source_path_invalid');
    }

    if (!found.isDirectory) {
      return fail('workspace_path_exists');
    }

    const marker = await attempt(trace, () => readWorkspaceMarker(workspaceRoot));

    if (!marker.success) {
      return marker;
    }

    if (marker.data) {
      const mine =
        marker.data.project === manifest.project.id &&
        marker.data.workspace === name &&
        (await canonical(marker.data.primaryRoot)) === (await canonical(projectRoot));

      return mine
        ? succeed(undefined)
        : failWithDetails('workspace_owned_elsewhere', {
            stderr: `The workspace belongs to ${marker.data.primaryRoot}`,
            exitCode: null,
          });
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

    return foreign.length
      ? failWithDetails('workspace_path_exists', { stderr: foreign.join('\n'), exitCode: null })
      : succeed(undefined);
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

  return operation<EnsureInput, EnsureOutput>('Workspaces.Ensure', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const { context, name, branches } = input;
    const { manifest, projectRoot } = context;

    try {
      const workspaceRoot = join(await canonical(workspacesRoot(manifest, projectRoot)), name);
      const repositories: Repository[] = [];

      for (const [key, repository] of Object.entries(manifest.repositories)) {
        const workspacePath = await containedPath(workspaceRoot, repository.path);

        if (!workspacePath) {
          return fail('repository_path_invalid');
        }

        repositories.push({
          key,
          primaryPath: resolve(projectRoot, manifest.compose.projectDirectory, repository.path),
          workspacePath,
        });
      }

      // Everything that can refuse is checked before the first change.
      for (const { key, primaryPath } of repositories) {
        for (const file of manifest.repositories[key].environmentFiles) {
          const source = join(primaryPath, file.source);

          if (file.workspaceSource === 'primary' && !(await lstat(source))) {
            return failWithDetails('source_path_invalid', {
              stderr: `${source} does not exist`,
              exitCode: null,
            });
          }
        }
      }

      const inspected = await inspectFolder({ ...input, workspaceRoot, repositories });

      if (!inspected.success) {
        return inspected;
      }

      await Deno.mkdir(workspaceRoot, { recursive: true });

      for (const { key, primaryPath, workspacePath } of repositories) {
        if (!(await lstat(join(workspacePath, '.git')))) {
          const created = await git.worktree({
            primaryPath,
            workspacePath,
            branch: branches[key] ?? `${manifest.workspaces.branchPrefix}${name}`,
            baseRef: manifest.repositories[key].baseRef ?? '',
          });

          if (!created.success) {
            return created;
          }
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

      if (!(await markerFolderSafe(workspaceRoot))) {
        return fail('source_path_invalid');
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

      return succeed({ workspaceRoot });
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) {
        return fail('permission_required');
      }

      if (isSystemError(error)) {
        return failWithDetails('workspace_creation_failed', {
          stderr: error.message,
          exitCode: null,
        });
      }

      throw error;
    }
  });
}
