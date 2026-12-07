import { basename, join } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Notice } from '@/core/notice.ts';
import { isSystemError } from '@/core/systemError.ts';
import type { Git } from '@/infrastructure/git.ts';
import { canonical } from '@/infrastructure/paths.ts';
import {
  activeServices,
  composeFileNames,
  composeSource,
  environmentCandidates,
  pickComposeFiles,
  readCompose,
} from '@/projects/composeFile.ts';
import { type ComposeEdit, draftManifest } from '@/projects/initDraft.ts';

type PlanInitInput = {
  git: Git;
  // Where the command was run: the folder ace.yaml goes in.
  directory: string;
};

export type InitPlan = {
  manifestPath: string;
  projectId: string;
  // The ace.yaml, as it would be written.
  manifest: string;
  edits: ComposeEdit[];
  notes: Notice[];
};

// The override names Compose pairs with each default name.
const candidateNames = composeFileNames.flatMap((name) => {
  const stem = name.replace(/\.ya?ml$/, '');

  return [name, `${stem}.override.yaml`, `${stem}.override.yml`];
});

/**
 * Projects.Init.Plan: the ace.yaml `ace init` would write in the folder, made from the Compose
 * file there, and the edits of that Compose file a second copy of the stack needs. It writes
 * nothing.
 *
 * @returns Where ace.yaml goes, its text, the project id, the Compose edits and the notes.
 * @error `manifest_exists`: the folder already has an ace.yaml.
 * @error `compose_file_not_found`: the folder has no compose.yaml, compose.yml,
 *   docker-compose.yaml or docker-compose.yml.
 * @error `compose_file_invalid`: a Compose file is not a YAML mapping, or its `services` is not one.
 * @error `compose_services_missing`: the files declare no service `ace up` would start: none at all,
 *   or every one has a profile.
 * @error `init_not_repository_root`: the folder is inside a Git repository but is not its top.
 * @error `permission_required`: a file of the folder cannot be read.
 * @error `setup_file_failed`: the system refused to read a file in any other way.
 * @error Git's own refusals (`git_failed`, `process_unavailable`) pass through.
 */
export const PlanInit = operation({
  name: 'Projects.Init.Plan',
  validate,

  process,
});

async function validate({ git, directory }: PlanInitInput): Promise<InitPlan> {
  try {
    return await draft(git, await canonical(directory));
  } catch (error) {
    return reject(fileFailure(error));
  }
}

function process(_input: PlanInitInput, plan: Awaited<ReturnType<typeof validate>>): InitPlan {
  return plan;
}

// Planning only looks, so every refusal is known here, in the order a person would fix them.
async function draft(git: Git, root: string): Promise<InitPlan> {
  const manifestPath = join(root, 'ace.yaml');

  if (await exists(manifestPath)) {
    return reject('manifest_exists');
  }

  const present = await presentFiles(root, candidateNames);
  const { files, ignored } = pickComposeFiles(present);

  if (!files.length) {
    return reject('compose_file_not_found');
  }

  const texts = Object.fromEntries(
    await Promise.all(files.map(async (file) => [file, await Deno.readTextFile(join(root, file))])),
  );

  const contents = readCompose(files.map((file) => composeSource(file, texts[file])));

  if (!contents) {
    return reject('compose_file_invalid');
  }

  if (!activeServices(contents).length) {
    return reject('compose_services_missing');
  }

  const inRepository = await repositoryTop(git, root);

  const unignored = inRepository
    ? await git.unignoredFiles(root, await presentFiles(root, environmentCandidates(contents)))
    : [];

  const { projectId, text, edits, notes } = draftManifest({
    folderName: basename(root),
    composeFiles: files,
    ignoredComposeFiles: ignored,
    texts,
    contents,
    inRepository,
    unignored,
  });

  return { manifestPath, projectId, manifest: text, edits, notes };
}

// Whether the folder is the top of a Git repository. One inside a repository cannot be a
// worktree's root and is refused.
async function repositoryTop(git: Git, root: string): Promise<boolean> {
  const top = await git.checkoutTop(root);

  if (top === null) {
    return false;
  }

  if ((await canonical(top)) !== root) {
    return reject('init_not_repository_root');
  }

  return true;
}

// Those of the files, relative to the folder, that are there as plain files (or links to them).
async function presentFiles(root: string, files: string[]): Promise<string[]> {
  const found = await Promise.all(files.map((file) => plainFile(join(root, file))));

  return files.filter((_, index) => found[index]);
}

async function plainFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// What a refused file operation of `init` is called; a rejection and a defect go on as they are.
export function fileFailure(error: unknown): string {
  if (error instanceof Rejection) {
    throw error;
  }

  if (error instanceof Deno.errors.PermissionDenied) {
    return 'permission_required';
  }

  if (!isSystemError(error)) {
    throw error;
  }

  return 'setup_file_failed';
}
