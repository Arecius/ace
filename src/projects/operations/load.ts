import { parse } from '@std/yaml';
import { dirname, resolve, isAbsolute } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import { isSystemError } from '@/core/system-error.ts';
import { canonical, containedPath, contains } from '@/infrastructure/paths.ts';
import { ManifestSchema, type Manifest, type Project } from '@/projects/schemas.ts';
import { validateReferences } from '@/projects/validation.ts';

export type LoadInput = { manifestFile: string; definitionDirectory?: string };

/**
 * Projects.Load: reads an ace.yaml and checks everything it names. `definitionDirectory` is where every relative
 * path of the manifest resolves from; it is the manifest's own folder unless a workspace reads the
 * primary's manifest for a folder of its own.
 *
 * @returns The project: its manifest, where it lives and the hash of its definition files.
 * @error `manifest_invalid`: the file cannot be read or parsed, or does not match the schema.
 * @error `permission_required`: a file or folder of the project cannot be read.
 * @error `repository_path_invalid`: a repository, or one of its environment files, leaves the
 *   project, or two repositories overlap.
 * @error `workspace_mode_unsupported`: `directory` workspaces with repositories declared.
 * @error `task_environment_path_invalid`: a task's environment file leaves its owner's folder.
 * @error `deploy_environment_path_invalid`: a deploy's environment file leaves its owner's folder.
 * @error `definition_path_invalid`: a Compose file or environment file leaves the project.
 * @error The identifiers of `validateReferences`, when the manifest names what it does not declare.
 */
export function createLoad({ trace }: { trace: Trace }) {
  return operation({
    name: 'Projects.Load',
    trace,
    validate,

    async process(
      _input: LoadInput,
      { manifest, manifestPath, directory, root, contents, unresolvedDefinitions },
    ): Promise<Project> {
      const encodedContents = new TextEncoder().encode(JSON.stringify(contents));
      const digest = await crypto.subtle.digest('SHA-256', encodedContents);
      const hashBytes = new Uint8Array(digest);
      const hash = Array.from(hashBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

      return {
        manifest,
        manifestPath,
        directory,
        root,
        hash,
        unresolvedDefinitions,
      };
    },
  });

  async function validate({ manifestFile, definitionDirectory }: LoadInput) {
    try {
      const manifestPath = await canonical(manifestFile);
      const directory = definitionDirectory ?? dirname(manifestPath);
      const raw = await Deno.readTextFile(manifestPath);
      const parsed = ManifestSchema.safeParse(parse(raw));

      if (!parsed.success) {
        return reject('manifest_invalid');
      }

      const manifest = parsed.data;
      const errors = validateReferences(manifest);

      if (errors.length) {
        return reject(...errors);
      }

      const root = await canonical(resolve(directory, manifest.compose.projectDirectory));
      const paths: string[] = [];

      for (const repository of Object.values(manifest.repositories)) {
        const path = await containedPath(root, repository.path);

        if (!path || paths.some((other) => contains(path, other) || contains(other, path))) {
          return reject('repository_path_invalid');
        }

        paths.push(path);

        for (const file of repository.environmentFiles) {
          if (
            !(await containedPath(path, file.source)) ||
            !(await containedPath(path, file.destination))
          ) {
            return reject('repository_path_invalid');
          }
        }
      }

      if (manifest.workspaces.mode === 'directory' && paths.length) {
        return reject('workspace_mode_unsupported');
      }

      const taskFileErrors = await validateTaskFiles({ manifest, directory, root });

      if (taskFileErrors.length) {
        return reject(...taskFileErrors);
      }

      const deployFileErrors = await validateDeployFiles({ manifest, directory, root });

      if (deployFileErrors.length) {
        return reject(...deployFileErrors);
      }

      const contents = [raw];
      const unresolvedDefinitions: string[] = [];

      for (const file of [...manifest.compose.files, ...manifest.compose.environmentFiles]) {
        const path = await containedPath(root, resolve(directory, file));

        if (!path) {
          return reject('definition_path_invalid');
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

      return { manifest, manifestPath, directory, root, contents, unresolvedDefinitions };
    } catch (error) {
      if (error instanceof Deno.errors.PermissionDenied) {
        return reject('permission_required');
      }

      // A file that cannot be read, or YAML that cannot be parsed. Anything else is a defect.
      if (isSystemError(error) || error instanceof SyntaxError) {
        return reject('manifest_invalid');
      }

      throw error;
    }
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
