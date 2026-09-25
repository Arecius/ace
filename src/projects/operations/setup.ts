import { basename, dirname, join } from '@std/path';
import { fail, type Operation, type OperationResult, succeed } from '@/core/operation.ts';
import { createGit } from '@/infrastructure/git.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { State } from '@/infrastructure/state.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';
import { createPlanSetup, type SetupPlan, validateRepositoryPath } from './plan-setup.ts';

type SetupInput = {
  project: Project;
  offline: boolean;
};

type SetupResult = {
  plan: SetupPlan;
  cloned: string[];
  environmentFiles: string[];
};

type Dependencies = {
  state: State;
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

function fileFailure(error: unknown): string {
  return error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
    ? 'permission_required'
    : 'source_missing';
}

async function validateEnvironmentSource({
  repositoryRoot,
  source,
}: {
  repositoryRoot: string;
  source: string;
}): Promise<OperationResult<string>> {
  try {
    const information = await Deno.lstat(source);

    if (information.isSymlink || !information.isFile) {
      return fail('source_path_invalid');
    }

    const path = await containedPath(repositoryRoot, source);

    return path && contains(await canonical(repositoryRoot), path)
      ? succeed(path)
      : fail('source_path_invalid');
  } catch (error) {
    return fail(fileFailure(error));
  }
}

async function validateDestinationParent({
  repositoryRoot,
  destination,
}: {
  repositoryRoot: string;
  destination: string;
}): Promise<OperationResult<string>> {
  try {
    const root = await canonical(repositoryRoot);
    const parent = await containedPath(root, dirname(destination));

    return parent && contains(root, parent) ? succeed(parent) : fail('source_path_invalid');
  } catch (error) {
    return fail(fileFailure(error));
  }
}

async function copyEnvironment({
  repositoryRoot,
  source,
  destination,
  signal,
}: {
  repositoryRoot: string;
  source: string;
  destination: string;
  signal: AbortSignal;
}): Promise<OperationResult<boolean>> {
  const validatedSource = await validateEnvironmentSource({ repositoryRoot, source });

  if (!validatedSource.success) {
    return validatedSource;
  }

  const validatedParent = await validateDestinationParent({ repositoryRoot, destination });

  if (!validatedParent.success) {
    return validatedParent;
  }

  let input: Deno.FsFile;

  try {
    input = await Deno.open(validatedSource.data, { read: true });

    if (!(await input.stat()).isFile) {
      input.close();

      return fail('source_path_invalid');
    }
  } catch (error) {
    return fail(fileFailure(error));
  }

  try {
    if (signal.aborted) {
      return fail('operation_cancelled');
    }

    await Deno.mkdir(validatedParent.data, { recursive: true });

    const createdParent = await validateDestinationParent({ repositoryRoot, destination });

    if (!createdParent.success) {
      return createdParent;
    }

    const target = join(createdParent.data, basename(destination));
    let output: Deno.FsFile;

    if (signal.aborted) {
      return fail('operation_cancelled');
    }

    try {
      output = await Deno.open(target, { createNew: true, write: true, mode: 0o600 });
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        return succeed(false);
      }

      return fail(fileFailure(error));
    }

    try {
      const buffer = new Uint8Array(65536);
      let bytes = await input.read(buffer);

      while (bytes !== null) {
        let offset = 0;

        while (offset < bytes) {
          if (signal.aborted) {
            throw new DOMException('operation_cancelled', 'AbortError');
          }

          offset += await output.write(buffer.subarray(offset, bytes));
        }

        bytes = await input.read(buffer);
      }
    } catch (error) {
      output.close();
      await Deno.remove(target);

      return error instanceof DOMException && error.name === 'AbortError'
        ? fail('operation_cancelled')
        : fail(fileFailure(error));
    }

    output.close();

    return succeed(true);
  } finally {
    input.close();
  }
}

export function createSetup({
  state,
  trace,
  runner,
  signal,
}: Dependencies): Operation<SetupInput, SetupResult> {
  const git = createGit({ runner, signal });
  const planSetup = createPlanSetup({ trace });
  const { report } = trace;

  return operation('Projects.Setup', trace, async ({ project, offline }) => {
    const planned = await planSetup.execute({ project, offline });

    if (!planned.success) {
      return planned;
    }

    trace.emit({
      timestamp: new Date().toISOString(),
      level: 'info',
      event: 'planned',
      invocationId: trace.invocationId,
      correlationId: trace.invocationId,
      transactionId: null,
      operation: 'Projects.Setup',
      projectId: trace.projectId,
      workspaceId: trace.workspaceId,
      context: { plan: planned.data },
    });

    const cloned: string[] = [];
    const environmentFiles: string[] = [];
    const plannedEnvironmentFiles = new Set(planned.data.environmentFiles);

    report.setup = { cloned, environmentFiles };

    try {
      for (const [key, repository] of Object.entries(project.manifest.repositories).sort(
        ([left], [right]) => left.localeCompare(right),
      )) {
        const repositoryPath = await validateRepositoryPath({
          projectRoot: project.root,
          repositoryPath: repository.path,
        });

        if (!repositoryPath.success) {
          return repositoryPath;
        }

        let destination = repositoryPath.data;

        if (planned.data.repositories.includes(key)) {
          await state.journal(
            trace.invocationId,
            'repository_clone',
            destination,
            'intent',
            [],
            signal,
          );

          await Deno.mkdir(dirname(destination), { recursive: true });
          const created = await git.clone({ remote: repository.remote!, destination });

          if (!created.success) {
            await state.journal(
              trace.invocationId,
              'repository_clone',
              destination,
              'failed',
              created.errors,
              signal,
            );

            return created;
          }

          const clonedPath = await validateRepositoryPath({
            projectRoot: project.root,
            repositoryPath: repository.path,
          });

          if (!clonedPath.success) {
            await state.journal(
              trace.invocationId,
              'repository_clone',
              destination,
              'failed',
              clonedPath.errors,
              signal,
            );

            return clonedPath;
          }

          destination = clonedPath.data;
          cloned.push(key);

          await state.journal(
            trace.invocationId,
            'repository_clone',
            destination,
            'completed',
            [],
            signal,
          );
        }

        if (signal.aborted) {
          return fail('operation_cancelled');
        }

        for (const file of repository.environmentFiles) {
          const source = join(destination, file.source);
          const target = join(destination, file.destination);

          if (plannedEnvironmentFiles.has(target)) {
            if (signal.aborted) {
              return fail('operation_cancelled');
            }

            await state.journal(trace.invocationId, 'copy_file', target, 'intent', [], signal);

            if (signal.aborted) {
              return fail('operation_cancelled');
            }

            const copied = await copyEnvironment({
              repositoryRoot: destination,
              source,
              destination: target,
              signal,
            });

            if (!copied.success) {
              await state.journal(
                trace.invocationId,
                'copy_file',
                target,
                'failed',
                copied.errors,
                signal,
              );

              return copied;
            }

            if (copied.data) {
              environmentFiles.push(target);
            }

            await state.journal(trace.invocationId, 'copy_file', target, 'completed', [], signal);
          }
        }
      }

      // A copy that finished as cancellation arrived stays in the report inventory.
      if (signal.aborted) {
        return fail('operation_cancelled');
      }

      return succeed({ plan: planned.data, cloned, environmentFiles });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return fail('operation_cancelled');
      }

      throw error;
    }
  });
}
