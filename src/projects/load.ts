import { parse } from '@std/yaml';
import { dirname, resolve, isAbsolute } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { isSystemError } from '@/core/system-error.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import { ManifestSchema, type Manifest, type Project } from './schemas.ts';
import { validateReferences } from './validation.ts';

// `directory` is where every relative path of the manifest resolves from; it is the manifest's
// own folder unless a workspace reads the primary's manifest for a folder of its own.
export async function loadProject(
  manifestFile: string,
  definitionDirectory?: string,
): Promise<OperationResult<Project>> {
  try {
    const manifestPath = await canonical(manifestFile);
    const directory = definitionDirectory ?? dirname(manifestPath);
    const raw = await Deno.readTextFile(manifestPath);
    const parsed = ManifestSchema.safeParse(parse(raw));

    if (!parsed.success) {
      return fail('manifest_invalid');
    }

    const manifest = parsed.data;
    const errors = validateReferences(manifest);

    if (errors.length) {
      return fail(...errors);
    }

    const root = await canonical(resolve(directory, manifest.compose.projectDirectory));
    const paths: string[] = [];

    for (const repository of Object.values(manifest.repositories)) {
      const path = await containedPath(root, repository.path);

      if (!path || paths.some((other) => contains(path, other) || contains(other, path))) {
        return fail('repository_path_invalid');
      }

      paths.push(path);

      for (const file of repository.environmentFiles) {
        if (
          !(await containedPath(path, file.source)) ||
          !(await containedPath(path, file.destination))
        ) {
          return fail('repository_path_invalid');
        }
      }
    }

    if (manifest.workspaces.mode === 'directory' && paths.length) {
      return fail('workspace_mode_unsupported');
    }

    const taskFileErrors = await validateTaskFiles({ manifest, directory, root });

    if (taskFileErrors.length) {
      return fail(...taskFileErrors);
    }

    const deployFileErrors = await validateDeployFiles({ manifest, directory, root });

    if (deployFileErrors.length) {
      return fail(...deployFileErrors);
    }

    const contents = [raw];
    const unresolvedDefinitions: string[] = [];

    for (const file of [...manifest.compose.files, ...manifest.compose.environmentFiles]) {
      const path = await containedPath(root, resolve(directory, file));

      if (!path) {
        return fail('definition_path_invalid');
      }

      try {
        contents.push(await Deno.readTextFile(path));
      } catch (error) {
        if (error instanceof Deno.errors.NotFound) {
          unresolvedDefinitions.push(path);
        } else {
          throw error;
        }
      }
    }

    const encodedContents = new TextEncoder().encode(JSON.stringify(contents));
    const digest = await crypto.subtle.digest('SHA-256', encodedContents);
    const hashBytes = new Uint8Array(digest);
    const hash = Array.from(hashBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

    return succeed({
      manifest,
      manifestPath,
      directory,
      root,
      hash,
      unresolvedDefinitions,
    });
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied) {
      return fail('permission_required');
    }

    // A file that cannot be read, or YAML that cannot be parsed. Anything else is a defect.
    if (isSystemError(error) || error instanceof SyntaxError) {
      return fail('manifest_invalid');
    }

    throw error;
  }
}

async function validateTaskFiles({
  manifest,
  directory,
  root,
}: {
  manifest: Manifest;
  directory: string;
  root: string;
}): Promise<string[]> {
  for (const task of Object.values(manifest.tasks)) {
    const repositoryKey = task.repository ?? manifest.services[task.service]?.repositories[0];
    const repository = repositoryKey ? manifest.repositories[repositoryKey] : undefined;
    const ownerRoot = repository ? resolve(root, repository.path) : directory;

    for (const file of task.environmentFiles) {
      if (isAbsolute(file) || !(await containedPath(ownerRoot, file))) {
        return ['task_environment_path_invalid'];
      }
    }
  }

  return [];
}

async function validateDeployFiles({
  manifest,
  directory,
  root,
}: {
  manifest: Manifest;
  directory: string;
  root: string;
}): Promise<string[]> {
  for (const deploy of Object.values(manifest.deploy)) {
    const repository = deploy.repository ? manifest.repositories[deploy.repository] : undefined;
    const ownerRoot = repository ? resolve(root, repository.path) : directory;

    for (const file of deploy.environmentFiles) {
      if (isAbsolute(file) || !(await containedPath(ownerRoot, file))) {
        return ['deploy_environment_path_invalid'];
      }
    }
  }

  return [];
}
