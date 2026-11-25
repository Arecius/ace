import { resolve } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import type { Project } from '@/projects/schemas.ts';

type PlanSetupInput = {
  project: Project;
};

export type SetupPlan = {
  repositories: string[];
  environmentFiles: string[];
};

type PlanSetupDependencies = {
  trace: Trace;
};

/**
 * Projects.Setup.Plan: what a setup of the project would do, without doing it.
 *
 * @returns The repositories to clone and the environment files to copy.
 * @error `repository_path_invalid`: a repository's path leaves the project.
 * @error `source_missing`: a repository is absent and has no remote, or a path cannot be looked at.
 * @error `permission_required`: a path cannot be read.
 */
export function createPlanSetup({ trace }: PlanSetupDependencies) {
  return operation({
    name: 'Projects.Setup.Plan',
    trace,
    validate,

    process(_input: PlanSetupInput, plan): SetupPlan {
      return plan;
    },
  });

  // Planning only looks, so every refusal is known here, in the order the folders are walked.
  async function validate({ project }: PlanSetupInput): Promise<SetupPlan> {
    const repositories: string[] = [];
    const environmentFiles = new Set<string>();

    const declaredRepositories = Object.entries(project.manifest.repositories).sort(
      ([left], [right]) => left.localeCompare(right),
    );

    for (const [key, repository] of declaredRepositories) {
      const destination = await validateRepositoryPath({
        projectRoot: project.root,
        repositoryPath: repository.path,
      });

      const absent = await missing(destination);

      if (absent && !repository.remote) {
        return reject('source_missing');
      }

      if (absent) {
        repositories.push(key);
      }

      for (const file of repository.environmentFiles) {
        const target = resolve(destination, file.destination);

        if (await missing(target)) {
          environmentFiles.add(target);
        }
      }
    }

    return { repositories, environmentFiles: [...environmentFiles] };
  }
}

export async function validateRepositoryPath({
  projectRoot,
  repositoryPath,
}: {
  projectRoot: string;
  repositoryPath: string;
}): Promise<string> {
  let root: string;
  let path: string | null;

  try {
    root = await canonical(projectRoot);
    path = await containedPath(root, repositoryPath);
  } catch (error) {
    return reject(fileFailure(error));
  }

  return path && contains(root, path) ? path : reject('repository_path_invalid');
}

async function missing(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return false;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return true;
    }

    return reject(fileFailure(error));
  }
}

function fileFailure(error: unknown): string {
  return error instanceof Deno.errors.PermissionDenied ? 'permission_required' : 'source_missing';
}
