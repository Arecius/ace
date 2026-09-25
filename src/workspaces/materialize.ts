import { dirname, join, relative, resolve } from '@std/path';
import { fail, type Failure, type OperationResult, succeed } from '@/core/operation.ts';
import { canonical, contains } from '@/infrastructure/paths.ts';
import { createGit } from '@/infrastructure/git.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import type { Trace } from '@/infrastructure/trace.ts';
import { loadProject } from '@/projects/load.ts';
import type { Project } from '@/projects/schemas.ts';
import type { MaterializationFailure, SourceMaterializer } from './contracts.ts';
import type { Resource, Workspace } from './schemas.ts';

type Dependencies = {
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

function sourceClosure(project: Project, selected: string[]): OperationResult<string[]> {
  const required = new Set(selected);

  if (project.manifest.compose.definitionRepository) {
    required.add(project.manifest.compose.definitionRepository);
  }

  const visit = (key: string): boolean => {
    const repository = project.manifest.repositories[key];

    if (!repository) {
      return false;
    }

    for (const dependency of repository.requires) {
      if (!required.has(dependency)) {
        required.add(dependency);

        if (!visit(dependency)) {
          return false;
        }
      }
    }

    return true;
  };

  for (const key of [...required]) {
    if (!visit(key)) {
      return fail('repository_unknown');
    }
  }

  return succeed([...required].sort());
}

function fileFailure(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return 'operation_cancelled';
  }

  return error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
    ? 'permission_required'
    : 'source_missing';
}

function checkCancellation(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('Operation cancelled', 'AbortError');
  }
}

function recordFile(resources: Resource[], id: string, operationId: string): Resource {
  const resource: Resource = {
    kind: 'file',
    id,
    ownership: 'workspace',
    persistent: false,
    createdByOperation: operationId,
    state: 'present',
  };

  resources.push(resource);

  return resource;
}

async function createDirectories(
  path: string,
  resources: Resource[],
  operationId: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    if ((await Deno.stat(path)).isDirectory) {
      return;
    }

    throw new Deno.errors.AlreadyExists();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw error;
    }
  }

  await createDirectories(dirname(path), resources, operationId, signal);
  checkCancellation(signal);
  await Deno.mkdir(path);
  recordFile(resources, path, operationId);
}

async function validateSource({
  source,
  sourceRoot,
  state,
  operationId,
  signal,
}: {
  source: string;
  sourceRoot: string;
  state: State;
  operationId: string;
  signal: AbortSignal;
}): Promise<OperationResult<void>> {
  const validated = await readableFile(source, sourceRoot);

  if (!validated.success) {
    await state.journal(operationId, 'validate_source', source, 'failed', validated.errors, signal);
  }

  return validated;
}

async function readableFile(source: string, sourceRoot: string): Promise<OperationResult<void>> {
  try {
    const [actualSource, actualRoot] = await Promise.all([
      canonical(source),
      canonical(sourceRoot),
    ]);

    if (!contains(actualRoot, actualSource)) {
      return fail('source_path_invalid');
    }

    if (!(await Deno.stat(actualSource)).isFile) {
      return fail('source_missing');
    }

    (await Deno.open(actualSource, { read: true })).close();

    return succeed(undefined);
  } catch (error) {
    return fail(fileFailure(error));
  }
}

async function writeCopy({
  source,
  destination,
  signal,
  resources,
  operationId,
}: {
  source: string;
  destination: string;
  signal: AbortSignal;
  resources: Resource[];
  operationId: string;
}): Promise<Resource | null> {
  const input = await Deno.open(source, { read: true });

  try {
    if (!(await input.stat()).isFile) {
      throw new Deno.errors.NotFound();
    }

    let output: Deno.FsFile;

    try {
      checkCancellation(signal);
      output = await Deno.open(destination, { createNew: true, write: true, mode: 0o600 });
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        return null;
      }

      throw error;
    }

    const resource = recordFile(resources, destination, operationId);

    try {
      const buffer = new Uint8Array(65536);
      let bytes = await input.read(buffer);

      while (bytes !== null) {
        let offset = 0;

        while (offset < bytes) {
          checkCancellation(signal);
          offset += await output.write(buffer.subarray(offset, bytes));
        }

        bytes = await input.read(buffer);
      }

      checkCancellation(signal);
    } catch (error) {
      output.close();
      await Deno.remove(destination);
      resources.splice(resources.indexOf(resource), 1);

      throw error;
    }

    output.close();

    return resource;
  } finally {
    input.close();
  }
}

async function copyFile({
  source,
  destination,
  state,
  operationId,
  resources,
  signal,
  sourceRoot,
  destinationRoot,
  skipExisting,
}: {
  source: string;
  destination: string;
  state: State;
  operationId: string;
  resources: Resource[];
  signal: AbortSignal;
  sourceRoot: string;
  destinationRoot: string;
  skipExisting: boolean;
}): Promise<OperationResult<Resource | null>> {
  if (signal.aborted) {
    return fail('operation_cancelled');
  }

  await state.journal(operationId, 'copy_file', destination, 'intent', [], signal);

  if (signal.aborted) {
    return fail('operation_cancelled');
  }

  const readable = await readableFile(source, sourceRoot);

  if (!readable.success) {
    await state.journal(operationId, 'copy_file', destination, 'failed', readable.errors, signal);

    return readable;
  }

  try {
    const [actualDestination, actualDestinationRoot] = await Promise.all([
      canonical(destination),
      canonical(destinationRoot),
    ]);

    if (!contains(actualDestinationRoot, actualDestination)) {
      await state.journal(
        operationId,
        'copy_file',
        destination,
        'failed',
        ['source_path_invalid'],
        signal,
      );

      return fail('source_path_invalid');
    }

    checkCancellation(signal);
    await createDirectories(dirname(destination), resources, operationId, signal);
    const resource = await writeCopy({ source, destination, signal, resources, operationId });

    if (resource === null && !skipExisting) {
      await state.journal(
        operationId,
        'copy_file',
        destination,
        'failed',
        ['source_missing'],
        signal,
      );

      return fail('source_missing');
    }

    await state.journal(operationId, 'copy_file', destination, 'completed', [], signal);

    return succeed(resource);
  } catch (error) {
    await state.journal(
      operationId,
      'copy_file',
      destination,
      'failed',
      [fileFailure(error)],
      signal,
    );

    return fail(fileFailure(error));
  }
}

async function writeMarker({
  workspace,
  state,
  operationId,
  resources,
  signal,
}: {
  workspace: Workspace;
  state: State;
  operationId: string;
  resources: Resource[];
  signal: AbortSignal;
}): Promise<OperationResult<Resource>> {
  const path = join(workspace.root, '.ace', 'workspace.json');
  await state.journal(operationId, 'write_marker', path, 'intent', [], signal);

  try {
    const [root, marker] = await Promise.all([canonical(workspace.root), canonical(path)]);

    if (!contains(root, marker)) {
      await state.journal(
        operationId,
        'write_marker',
        path,
        'failed',
        ['source_path_invalid'],
        signal,
      );

      return fail('source_path_invalid');
    }
  } catch {
    await state.journal(
      operationId,
      'write_marker',
      path,
      'failed',
      ['source_path_invalid'],
      signal,
    );

    return fail('source_path_invalid');
  }

  try {
    const existing = JSON.parse(await Deno.readTextFile(path));

    if (
      existing.schemaVersion === 1 &&
      existing.installationId === workspace.installationId &&
      existing.workspaceId === workspace.id
    ) {
      await state.journal(operationId, 'write_marker', path, 'completed', [], signal);

      return succeed(
        workspace.resources.find((resource) => resource.id === path) ?? {
          kind: 'file',
          id: path,
          ownership: 'workspace',
          persistent: false,
          createdByOperation: null,
          state: 'present',
        },
      );
    }

    return fail('workspace_exists');
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound) && !(error instanceof SyntaxError)) {
      return fail('permission_required');
    }
  }

  try {
    checkCancellation(signal);
    await createDirectories(dirname(path), resources, operationId, signal);
    checkCancellation(signal);
    await Deno.writeTextFile(
      path,
      `${JSON.stringify({ schemaVersion: 1, installationId: workspace.installationId, workspaceId: workspace.id })}\n`,
      { createNew: true },
    );

    const resource = recordFile(resources, path, operationId);
    await state.journal(operationId, 'write_marker', path, 'completed', [], signal);

    return succeed(resource);
  } catch (error) {
    await state.journal(operationId, 'write_marker', path, 'failed', [], signal);

    return fail(
      error instanceof Deno.errors.AlreadyExists ? 'workspace_exists' : fileFailure(error),
    );
  }
}

async function retain({
  state,
  operationId,
  signal,
  resources,
  repositories,
  failure,
}: {
  state: State;
  operationId: string;
  resources: Resource[];
  repositories: Workspace['repositories'];
  failure: Failure;
  signal: AbortSignal;
}): Promise<MaterializationFailure> {
  let { errors } = failure;

  // A cancelled or failed retention record must not discard the inventory it describes.
  try {
    for (const resource of resources) {
      await state.journal(
        operationId,
        `retain_${resource.kind}`,
        resource.id,
        'retained',
        failure.errors,
        signal,
      );
    }
  } catch (error) {
    const journalError =
      error instanceof DOMException && error.name === 'AbortError'
        ? 'operation_cancelled'
        : 'internal_error';

    errors = [...new Set([...errors, journalError])];
  }

  return resources.length || Object.keys(repositories).length
    ? { ...failure, errors, retained: { resources, repositories } }
    : { ...failure, errors };
}

function environmentSource(
  file: Project['manifest']['repositories'][string]['environmentFiles'][number],
  { primaryPath, workspacePath }: { primaryPath: string; workspacePath: string },
): { source: string; sourceRoot: string } {
  const sourceRoot = file.workspaceSource === 'primary' ? primaryPath : workspacePath;

  return { source: join(sourceRoot, file.source), sourceRoot };
}

function workspaceManifestPath(project: Project, workspace: Workspace): string {
  return resolve(workspace.root, relative(project.root, project.manifestPath));
}

async function copyDefinitions({
  project,
  workspace,
  state,
  operationId,
  signal,
  resources,
}: {
  project: Project;
  workspace: Workspace;
  state: State;
  operationId: string;
  signal: AbortSignal;
  resources: Resource[];
}): Promise<OperationResult<void>> {
  const sourcePaths = [
    project.manifestPath,
    ...[...project.manifest.compose.files, ...project.manifest.compose.environmentFiles].map(
      (file) => resolve(dirname(project.manifestPath), file),
    ),
  ];

  const owned = new Set(workspace.resources.map((resource) => resource.id));

  for (const source of sourcePaths) {
    const destination = resolve(workspace.root, relative(project.root, source));
    let copyRequired = true;

    try {
      await Deno.stat(destination);

      if (owned.has(destination)) {
        copyRequired = false;
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        return fail('permission_required');
      }
    }

    if (copyRequired) {
      const copied = await copyFile({
        source,
        destination,
        state,
        operationId,
        resources,
        signal,
        sourceRoot: project.root,
        destinationRoot: workspace.root,
        skipExisting: false,
      });

      if (!copied.success) {
        return copied;
      }
    }
  }

  return succeed(undefined);
}

async function ensureWorkspaceRoot({
  workspace,
  project,
  repositories,
  state,
  operationId,
  resources,
  signal,
}: {
  workspace: Workspace;
  project: Project;
  repositories: string[];
  state: State;
  operationId: string;
  resources: Resource[];
  signal: AbortSignal;
}): Promise<OperationResult<Resource | null>> {
  if (Object.keys(workspace.repositories).length > 0 || workspace.resources.length > 0) {
    return succeed(null);
  }

  const rootRepository = repositories.some(
    (key) => project.manifest.repositories[key]?.path === '.',
  );

  if (rootRepository) {
    return succeed(null);
  }

  await state.journal(operationId, 'create_workspace_root', workspace.root, 'intent', [], signal);

  try {
    checkCancellation(signal);
    await createDirectories(dirname(workspace.root), resources, operationId, signal);
    checkCancellation(signal);
    await Deno.mkdir(workspace.root);
    const resource = recordFile(resources, workspace.root, operationId);
    await state.journal(
      operationId,
      'create_workspace_root',
      workspace.root,
      'completed',
      [],
      signal,
    );

    return succeed(resource);
  } catch (error) {
    await state.journal(operationId, 'create_workspace_root', workspace.root, 'failed', [], signal);

    return fail(
      error instanceof Deno.errors.AlreadyExists ? 'workspace_exists' : fileFailure(error),
    );
  }
}

export function createSourceMaterializer({
  state,
  trace,
  runner,
  signal,
}: Dependencies): SourceMaterializer {
  const git = createGit({ runner, signal });

  return {
    async materialize({ project, workspace, repositories, branches }) {
      if (signal.aborted) {
        return fail('operation_cancelled');
      }

      if (workspace.name === 'default') {
        const closure = sourceClosure(project, repositories);

        if (!closure.success) {
          return closure;
        }

        const records: Workspace['repositories'] = { ...workspace.repositories };

        for (const key of closure.data) {
          if (!records[key]) {
            const repository = project.manifest.repositories[key];
            const primary = await git.primary(resolve(project.root, repository.path));

            if (!primary.success) {
              return primary;
            }

            records[key] = primary.data;
          }
        }

        return succeed({ project, repositories: records, resources: [] });
      }

      const closure = sourceClosure(project, repositories);

      if (!closure.success) {
        return closure;
      }

      const records: Workspace['repositories'] = { ...workspace.repositories };
      const resources: Resource[] = [];
      const createdRepositories = new Set<string>();
      const operationId = trace.invocationId;
      const pending = closure.data.filter((key) => !records[key]);

      try {
        for (const key of pending) {
          const repository = project.manifest.repositories[key];
          const primaryPath = resolve(project.root, repository.path);

          for (const file of repository.environmentFiles) {
            if (/[\r\n]/.test(file.destination)) {
              return fail('source_path_invalid');
            }

            if (file.workspaceSource === 'primary') {
              const valid = await validateSource({
                ...environmentSource(file, { primaryPath, workspacePath: primaryPath }),
                state,
                operationId,
                signal,
              });

              if (!valid.success) {
                return valid;
              }
            }
          }
        }

        const root = await ensureWorkspaceRoot({
          workspace,
          project,
          repositories: closure.data,
          state,
          operationId,
          resources,
          signal,
        });

        if (!root.success) {
          return retain({
            state,
            operationId,
            signal,
            resources,
            repositories: records,
            failure: root,
          });
        }

        if (closure.data.length === 0 && Object.keys(records).length === 0) {
          const definitions = await copyDefinitions({
            project,
            workspace,
            state,
            operationId,
            signal,
            resources,
          });

          if (!definitions.success) {
            return retain({
              state,
              operationId,
              signal,
              resources,
              repositories: records,
              failure: definitions,
            });
          }
        }

        for (const key of pending) {
          const repository = project.manifest.repositories[key];
          const primaryPath = resolve(project.root, repository.path);
          const workspacePath = resolve(workspace.root, repository.path);

          const branch =
            branches[key] ?? `${project.manifest.workspaces.branchPrefix}${workspace.name}`;

          const baseRef = repository.baseRef ?? '';

          await state.journal(operationId, 'worktree_add', workspacePath, 'intent', [], signal);
          const created = await git.worktree({ primaryPath, workspacePath, branch, baseRef });

          if (!created.success) {
            await state.journal(operationId, 'worktree_add', workspacePath, 'failed', [], signal);

            return retain({
              state,
              operationId,
              signal,
              resources,
              repositories: records,
              failure: created,
            });
          }

          records[key] = created.data;
          createdRepositories.add(key);
          resources.push({
            kind: 'worktree',
            id: workspacePath,
            ownership: 'workspace',
            persistent: false,
            createdByOperation: operationId,
            state: 'present',
          });

          await state.journal(operationId, 'worktree_add', workspacePath, 'completed', [], signal);
        }

        for (const key of createdRepositories) {
          for (const file of project.manifest.repositories[key].environmentFiles) {
            if (file.workspaceSource !== 'primary') {
              const valid = await validateSource({
                ...environmentSource(file, records[key]),
                state,
                operationId,
                signal,
              });

              if (!valid.success) {
                return retain({
                  state,
                  operationId,
                  signal,
                  resources,
                  repositories: records,
                  failure: valid,
                });
              }
            }
          }
        }

        for (const key of createdRepositories) {
          const record = records[key];

          for (const file of project.manifest.repositories[key].environmentFiles) {
            const copied = await copyFile({
              ...environmentSource(file, record),
              destination: join(record.workspacePath, file.destination),
              state,
              operationId,
              resources,
              signal,
              destinationRoot: record.workspacePath,
              skipExisting: true,
            });

            if (!copied.success) {
              return retain({
                state,
                operationId,
                signal,
                resources,
                repositories: records,
                failure: copied,
              });
            }

            if (copied.data) {
              const excluded = await git.exclude(record.workspacePath, file.destination);

              if (!excluded.success) {
                return retain({
                  state,
                  operationId,
                  signal,
                  resources,
                  repositories: records,
                  failure: excluded,
                });
              }
            }
          }
        }

        if (signal.aborted) {
          return retain({
            state,
            operationId,
            signal,
            resources,
            repositories: records,
            failure: fail('operation_cancelled'),
          });
        }

        const marker = await writeMarker({ workspace, state, operationId, resources, signal });

        if (!marker.success) {
          return retain({
            state,
            operationId,
            signal,
            resources,
            repositories: records,
            failure: marker,
          });
        }

        if (!resources.some((resource) => resource.id === marker.data.id)) {
          resources.push(marker.data);
        }

        const markerRepository = Object.values(records).find(
          (record) => record.workspacePath === workspace.root,
        );

        if (markerRepository) {
          const excluded = await git.exclude(markerRepository.workspacePath, '.ace/workspace.json');

          if (!excluded.success) {
            return retain({
              state,
              operationId,
              signal,
              resources,
              repositories: records,
              failure: excluded,
            });
          }
        }

        if (signal.aborted) {
          return retain({
            state,
            operationId,
            signal,
            resources,
            repositories: records,
            failure: fail('operation_cancelled'),
          });
        }

        const manifest = await loadProject(workspaceManifestPath(project, workspace));

        if (!manifest.success) {
          return retain({
            state,
            operationId,
            signal,
            resources,
            repositories: records,
            failure: manifest,
          });
        }

        return succeed({ project: manifest.data, repositories: records, resources });
      } catch (error) {
        const failure =
          error instanceof DOMException && error.name === 'AbortError'
            ? fail('operation_cancelled')
            : fail('internal_error');

        return { ...failure, retained: { resources, repositories: records } };
      }
    },
  };
}
