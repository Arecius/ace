import { resolve } from '@std/path';
import { fail, type Operation, type OperationResult, succeed } from '@/core/operation.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Project } from '@/projects/schemas.ts';

type PlanSetupInput = {
  project: Project;
  offline: boolean;
};

export type SetupPlan = {
  repositories: string[];
  environmentFiles: string[];
};

type PlanSetupDependencies = {
  trace: Trace;
};

function fileFailure(error: unknown): string {
  return error instanceof Deno.errors.NotCapable || error instanceof Deno.errors.PermissionDenied
    ? 'permission_required'
    : 'source_missing';
}

export async function validateRepositoryPath({
  projectRoot,
  repositoryPath,
}: {
  projectRoot: string;
  repositoryPath: string;
}): Promise<OperationResult<string>> {
  try {
    const root = await canonical(projectRoot);
    const path = await containedPath(root, repositoryPath);

    return path && contains(root, path) ? succeed(path) : fail('repository_path_invalid');
  } catch (error) {
    return fail(fileFailure(error));
  }
}

async function missing(path: string): Promise<OperationResult<boolean>> {
  try {
    await Deno.lstat(path);

    return succeed(false);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return succeed(true);
    }

    return fail(fileFailure(error));
  }
}

function validateRepository({
  absent,
  remote,
  offline,
}: {
  absent: boolean;
  remote?: string;
  offline: boolean;
}): OperationResult<void> {
  if (absent && (!remote || offline)) {
    return fail('source_missing');
  }

  return succeed(undefined);
}

export function createPlanSetup({
  trace,
}: PlanSetupDependencies): Operation<PlanSetupInput, SetupPlan> {
  return operation('Projects.Setup.Plan', trace, async ({ project, offline }) => {
    const repositories: string[] = [];
    const environmentFiles = new Set<string>();

    const declaredRepositories = Object.entries(project.manifest.repositories).sort(
      ([left], [right]) => left.localeCompare(right),
    );

    for (const [key, repository] of declaredRepositories) {
      const repositoryPath = await validateRepositoryPath({
        projectRoot: project.root,
        repositoryPath: repository.path,
      });

      if (!repositoryPath.success) {
        return repositoryPath;
      }

      const destination = repositoryPath.data;
      const absent = await missing(destination);

      if (!absent.success) {
        return absent;
      }

      const validation = validateRepository({
        absent: absent.data,
        remote: repository.remote,
        offline,
      });

      if (!validation.success) {
        return validation;
      }

      if (absent.data) {
        repositories.push(key);
      }

      for (const file of repository.environmentFiles) {
        const target = resolve(destination, file.destination);
        const targetMissing = await missing(target);

        if (!targetMissing.success) {
          return targetMissing;
        }

        if (targetMissing.data) {
          environmentFiles.add(target);
        }
      }
    }

    return succeed({ repositories, environmentFiles: [...environmentFiles] });
  });
}
