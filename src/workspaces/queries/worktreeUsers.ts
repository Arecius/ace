// The projects of one repository share a workspace's worktree, so its folder is only free to delete
// when none of the others has anything of that workspace left in Docker.
import { basename, dirname, join, resolve } from '@std/path';
import { parse } from '@std/yaml';
import { reject } from '@/core/operation.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { ListNetworksByLabel } from '@/docker/operations/listNetworksByLabel.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';
import type { Git } from '@/git/git.ts';
import { ListFilesNamed } from '@/git/operations/listFilesNamed.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { isSystemError, onSystemError } from '@/core/systemError.ts';
import { WorkspaceMarkerSchema } from '@/workspaces/marker.ts';
import { ManifestSchema } from '@/projects/projects.ts';

const stackLabel = 'com.docker.compose.project';

const listings = {
  container: ListContainersByLabel,
  network: ListNetworksByLabel,
  volume: ListVolumesByLabel,
};

export type RepositoryProject = {
  // Null for an ace.yaml that is there but cannot be read.
  projectId: string | null;
  // The folder of its ace.yaml below the top of the repository, which its stacks are named after;
  // `.` at the top.
  projectPath: string;
};

// A project whose ace.yaml cannot be read has no id: Ace cannot tell whether it uses the worktree.
export type WorktreeUser =
  | { projectId: string; projectPath: string; composeProject: string }
  | { projectId?: undefined; projectPath: string };

type Workspace = {
  worktreeRoot: string;
  workspace: string;
  // The folder of this project's ace.yaml below the top, which is never one of the others.
  projectPath: string;
};

type WorktreeUsersInput = Workspace & {
  top: string;
  git: Git;
  inspection: Pick<DockerInspection, 'listByLabel'>;
};

/**
 * The other projects of the repository with containers, networks or volumes of this workspace in
 * this worktree, sorted by path, and those whose ace.yaml is there but cannot be read, with no id.
 * When the worktree's ace.yaml and the main checkout's name different ids, both are looked for.
 * @error `git_failed`: the files of the worktree or of the main checkout could not be listed.
 * @error The identifiers of the Docker listing, when Docker cannot be asked.
 */
export async function worktreeUsers(input: WorktreeUsersInput): Promise<WorktreeUser[]> {
  const { top, workspace, projectPath, git, inspection } = input;
  const worktreeRoot = await canonical(input.worktreeRoot);
  const projects = await repositoryProjects(git, worktreeRoot, top);
  const stacks = await dockerStacks(inspection);

  return usersAmong({ projects, stacks, worktreeRoot, workspace, projectPath });
}

// Whether the checkout holds an ace.yaml other than the one at its top: one Git listing.
export async function holdsOtherProjects(git: Git, checkout: string): Promise<boolean> {
  return (await projectPaths(git, checkout)).some((path) => path !== '.');
}

// The projects one checkout has an ace.yaml for: one Git listing.
export function checkoutProjects(git: Git, checkout: string): Promise<RepositoryProject[]> {
  return repositoryProjects(git, checkout, checkout);
}

// `worktreeRoot` must be a real path, as the Compose name hashes the folder it is given. A path
// with several ids is one user, under the first id whose stack Docker has.
export async function usersAmong(
  input: Workspace & { projects: RepositoryProject[]; stacks: Set<string> },
): Promise<WorktreeUser[]> {
  const { projects, stacks, worktreeRoot, workspace, projectPath } = input;
  const own = resolve(worktreeRoot, projectPath);
  const users: WorktreeUser[] = [];
  const byPath = new Map<string, RepositoryProject[]>();

  for (const project of projects) {
    const folder = resolve(worktreeRoot, project.projectPath);

    if (folder !== own) {
      byPath.set(folder, [...(byPath.get(folder) ?? []), project]);
    }
  }

  for (const [folder, copies] of byPath) {
    const user = await userAt(folder, copies, workspace, stacks);

    if (user) {
      users.push(user);
    }
  }

  return users.sort((one, other) => one.projectPath.localeCompare(other.projectPath));
}

async function userAt(
  folder: string,
  copies: RepositoryProject[],
  workspace: string,
  stacks: Set<string>,
): Promise<WorktreeUser | null> {
  const named = copies.flatMap(({ projectId, projectPath }) =>
    projectId === null ? [] : [{ projectId, projectPath }],
  );

  for (const { projectId, projectPath } of named) {
    const composeProject = await FetchComposeName.execute({
      project: projectId,
      workspace,
      folder,
    });

    if (stacks.has(composeProject)) {
      return { projectId, projectPath, composeProject };
    }
  }

  const unreadable = copies.find(({ projectId }) => projectId === null);

  return unreadable ? { projectPath: unreadable.projectPath } : null;
}

// Every project either checkout has an ace.yaml for, with the id of each copy: the worktree's first.
async function repositoryProjects(
  git: Git,
  worktreeRoot: string,
  top: string,
): Promise<RepositoryProject[]> {
  const checkouts = [...new Set([worktreeRoot, top])];
  const paths = new Set<string>();

  for (const checkout of checkouts) {
    for (const path of await projectPaths(git, checkout)) {
      paths.add(path);
    }
  }

  const projects: RepositoryProject[] = [];

  for (const projectPath of paths) {
    const seen = new Set<string>();

    for (const checkout of checkouts) {
      const read = await projectIn(join(checkout, projectPath));
      const key = JSON.stringify(read);

      if (read !== undefined && !seen.has(key)) {
        seen.add(key);
        projects.push({ ...read, projectPath });
      }
    }
  }

  return projects;
}

// The folders of a checkout with an ace.yaml Git tracks or would add, but those in a folder
// workspace: an old one left inside the repository is not another project of it. A listing that
// fails must not read as no projects.
async function projectPaths(git: Git, checkout: string): Promise<string[]> {
  const files =
    (await ListFilesNamed.execute({ git, path: checkout, name: 'ace.yaml' })) ??
    reject('git_failed');

  const paths: string[] = [];

  for (const path of files.filter((file) => basename(file) === 'ace.yaml').map(dirname)) {
    if (!(await inFolderWorkspace(checkout, path))) {
      paths.push(path);
    }
  }

  return paths;
}

// Whether the folder, or one above it below the top of the checkout, holds a workspace marker.
async function inFolderWorkspace(checkout: string, path: string): Promise<boolean> {
  for (let folder = path; folder !== '.'; folder = dirname(folder)) {
    if (await hasMarker(join(checkout, folder))) {
      return true;
    }
  }

  return false;
}

async function hasMarker(folder: string): Promise<boolean> {
  const marker = await Deno.readTextFile(join(folder, '.ace', 'workspace.json')).catch(
    onSystemError(null),
  );

  return marker !== null && WorkspaceMarkerSchema.safeParse(parsedJson(marker)).success;
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The id the folder's ace.yaml names; undefined when there is none, a null id when it cannot be
// read.
async function projectIn(folder: string): Promise<{ projectId: string | null } | undefined> {
  let text: string;

  try {
    text = await Deno.readTextFile(join(folder, 'ace.yaml'));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.NotADirectory) {
      return undefined;
    }

    if (isSystemError(error)) {
      return { projectId: null };
    }

    throw error;
  }

  try {
    const parsed = ManifestSchema.safeParse(parse(text));

    if (!parsed.success) {
      return { projectId: null };
    }

    return { projectId: parsed.data.project.id };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { projectId: null };
    }

    throw error;
  }
}

// The Compose project names Docker has containers, networks or volumes under.
async function dockerStacks(
  inspection: Pick<DockerInspection, 'listByLabel'>,
): Promise<Set<string>> {
  const stacks = new Set<string>();

  for (const kind of ['container', 'network', 'volume'] as const) {
    for (const object of await listings[kind].execute({ inspection, label: stackLabel })) {
      const labels = kind === 'container' ? object.Config?.Labels : object.Labels;
      const stack = labels?.[stackLabel];

      if (stack) {
        stacks.add(stack);
      }
    }
  }

  return stacks;
}
