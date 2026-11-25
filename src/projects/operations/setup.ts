import { basename, dirname, join } from '@std/path';
import { operation, reject, unwrap } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { createGit } from '@/infrastructure/git.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import type { Project } from '@/projects/schemas.ts';
import { createPlanSetup, type SetupPlan, validateRepositoryPath } from './plan-setup.ts';

type SetupInput = {
  project: Project;
};

type SetupResult = {
  plan: SetupPlan;
  cloned: string[];
  environmentFiles: string[];
};

type Dependencies = {
  trace: Trace;
  runner: ProcessRunner;
  signal: AbortSignal;
};

/**
 * Projects.Setup: clones the repositories that are missing and copies the environment files that
 * do not exist yet. What it cloned and copied so far is in the report under `setup`, also when it
 * is refused halfway.
 *
 * @returns The plan it followed, the repositories cloned and the environment files copied.
 * @error `repository_path_invalid`: a repository's path leaves the project.
 * @error `source_missing`: a repository has no remote or Git could not clone it, or an environment
 *   file's source is not there.
 * @error `source_path_invalid`: an environment file's source is not a plain file inside its
 *   repository, or its destination leaves the repository.
 * @error `permission_required`: a path cannot be read or written.
 * @error `operation_cancelled`: the run was cancelled.
 */
export function createSetup({ trace, runner, signal }: Dependencies) {
  const git = createGit({ runner, signal });
  const planSetup = createPlanSetup({ trace });
  const { report } = trace;

  return operation({
    name: 'Projects.Setup',
    trace,
    validate,

    async process({ project }: SetupInput, plan): Promise<SetupResult> {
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
        context: { plan },
      });

      const cloned: string[] = [];
      const environmentFiles: string[] = [];
      const plannedEnvironmentFiles = new Set(plan.environmentFiles);

      // The command line reads this inventory from the report, on success and on refusal.
      report.setup = { cloned, environmentFiles };

      try {
        for (const [key, repository] of Object.entries(project.manifest.repositories).sort(
          ([left], [right]) => left.localeCompare(right),
        )) {
          let destination = await validateRepositoryPath({
            projectRoot: project.root,
            repositoryPath: repository.path,
          });

          if (plan.repositories.includes(key)) {
            await Deno.mkdir(dirname(destination), { recursive: true });
            unwrap(await git.clone({ remote: repository.remote!, destination }));

            destination = await validateRepositoryPath({
              projectRoot: project.root,
              repositoryPath: repository.path,
            });

            cloned.push(key);
          }

          rejectWhenCancelled();

          for (const file of repository.environmentFiles) {
            const source = join(destination, file.source);
            const target = join(destination, file.destination);

            if (plannedEnvironmentFiles.has(target)) {
              rejectWhenCancelled();

              const copied = await copyEnvironment({
                repositoryRoot: destination,
                source,
                destination: target,
                signal,
              });

              if (copied) {
                environmentFiles.push(target);
              }
            }
          }
        }

        // A copy that finished as cancellation arrived stays in the report inventory.
        rejectWhenCancelled();

        return { plan, cloned, environmentFiles };
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          return reject('operation_cancelled');
        }

        throw error;
      }
    },
  });

  function validate({ project }: SetupInput): Promise<SetupPlan> {
    return planSetup.execute({ project });
  }

  function rejectWhenCancelled(): void {
    if (signal.aborted) {
      reject('operation_cancelled');
    }
  }
}

// Whether the file was copied; false when the destination already exists.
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
}): Promise<boolean> {
  const validatedSource = await validateEnvironmentSource({ repositoryRoot, source });
  const validatedParent = await validateDestinationParent({ repositoryRoot, destination });
  const input = await openSource(validatedSource);

  try {
    if (signal.aborted) {
      return reject('operation_cancelled');
    }

    await Deno.mkdir(validatedParent, { recursive: true });

    const createdParent = await validateDestinationParent({ repositoryRoot, destination });
    const target = join(createdParent, basename(destination));

    if (signal.aborted) {
      return reject('operation_cancelled');
    }

    const output = await createTarget(target);

    if (!output) {
      return false;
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
        ? reject('operation_cancelled')
        : reject(fileFailure(error));
    }

    output.close();

    return true;
  } finally {
    input.close();
  }
}

async function validateEnvironmentSource(input: {
  repositoryRoot: string;
  source: string;
}): Promise<string> {
  const path = await containedSource(input).catch((error) => reject(fileFailure(error)));

  return path ?? reject('source_path_invalid');
}

// The real path of a plain file inside the repository, or `null` when it is anything else.
async function containedSource({
  repositoryRoot,
  source,
}: {
  repositoryRoot: string;
  source: string;
}): Promise<string | null> {
  const information = await Deno.lstat(source);

  if (information.isSymlink || !information.isFile) {
    return null;
  }

  const path = await containedPath(repositoryRoot, source);

  return path && contains(await canonical(repositoryRoot), path) ? path : null;
}

async function validateDestinationParent({
  repositoryRoot,
  destination,
}: {
  repositoryRoot: string;
  destination: string;
}): Promise<string> {
  let root: string;
  let parent: string | null;

  try {
    root = await canonical(repositoryRoot);
    parent = await containedPath(root, dirname(destination));
  } catch (error) {
    return reject(fileFailure(error));
  }

  return parent && contains(root, parent) ? parent : reject('source_path_invalid');
}

async function openSource(path: string): Promise<Deno.FsFile> {
  let input: Deno.FsFile;
  let plainFile: boolean;

  try {
    input = await Deno.open(path, { read: true });
    plainFile = (await input.stat()).isFile;
  } catch (error) {
    return reject(fileFailure(error));
  }

  if (!plainFile) {
    input.close();

    return reject('source_path_invalid');
  }

  return input;
}

// The new file, or `null` when one is already there.
async function createTarget(target: string): Promise<Deno.FsFile | null> {
  try {
    return await Deno.open(target, { createNew: true, write: true, mode: 0o600 });
  } catch (error) {
    if (error instanceof Deno.errors.AlreadyExists) {
      return null;
    }

    return reject(fileFailure(error));
  }
}

function fileFailure(error: unknown): string {
  return error instanceof Deno.errors.PermissionDenied ? 'permission_required' : 'source_missing';
}
