// The projects of one repository share a workspace's worktree, so its folder is only free to delete
// when none of the others has anything of that workspace left in Docker.
import { basename, dirname, join, resolve } from '@std/path';
import { reject } from '@/core/operation.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { Git } from '@/infrastructure/git.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/composeName.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { manifestIn } from '@/projects/worktreeWorkspaces.ts';

const stackLabel = 'com.docker.compose.project';

export type RepositoryProject = {
  projectId: string;
  // The folder of its ace.yaml below the top of the repository; `.` at the top.
  projectPath: string;
};

export type WorktreeUser = RepositoryProject & { composeProject: string };

type Workspace = {
  worktreeRoot: string;
  workspace: string;
  // This project's own path below the top, which is never one of the others.
  projectPath: string;
};

type WorktreeUsersInput = Workspace & {
  top: string;
  git: Pick<Git, 'buildFiles'>;
  inspection: Pick<DockerInspection, 'listByLabel'>;
};

/**
 * The other projects of the repository with containers, networks or volumes of this workspace in
 * this worktree, sorted by path. A project whose ace.yaml cannot be read in the worktree nor in the
 * main checkout is not one of them.
 * @error `git_failed`: the files of the worktree or of the main checkout could not be listed.
 * @error The identifiers of the Docker listing, when Docker cannot be asked.
 */
export async function worktreeUsers(input: WorktreeUsersInput): Promise<WorktreeUser[]> {
  const { top, workspace, projectPath, git, inspection } = input;
  const worktreeRoot = await canonical(input.worktreeRoot);
  const projects = await repositoryProjects(git, [worktreeRoot, top]);
  const stacks = await dockerStacks(inspection);

  return usersAmong({ projects, stacks, worktreeRoot, workspace, projectPath });
}

// `worktreeRoot` must be a real path, as the Compose name hashes the folder it is given.
export async function usersAmong(
  input: Workspace & { projects: RepositoryProject[]; stacks: Set<string> },
): Promise<WorktreeUser[]> {
  const { projects, stacks, worktreeRoot, workspace, projectPath } = input;
  const own = resolve(worktreeRoot, projectPath);
  const users: WorktreeUser[] = [];

  const others = projects.filter((project) => resolve(worktreeRoot, project.projectPath) !== own);

  for (const project of others) {
    const composeProject = await composeProjectName({
      project: project.projectId,
      workspace,
      folder: resolve(worktreeRoot, project.projectPath),
    });

    if (stacks.has(composeProject)) {
      users.push({ ...project, composeProject });
    }
  }

  return users.sort((one, other) => one.projectPath.localeCompare(other.projectPath));
}

// Every project any of the checkouts of one repository has an ace.yaml for; the first checkout
// with a readable copy says its id.
export async function repositoryProjects(
  git: Pick<Git, 'buildFiles'>,
  checkouts: string[],
): Promise<RepositoryProject[]> {
  const paths = new Set<string>();

  for (const checkout of checkouts) {
    for (const path of await projectPaths(git, checkout)) {
      paths.add(path);
    }
  }

  const projects: RepositoryProject[] = [];

  for (const projectPath of paths) {
    const manifest = await firstManifest(checkouts.map((checkout) => join(checkout, projectPath)));

    if (manifest) {
      projects.push({ projectId: manifest.project.id, projectPath });
    }
  }

  return projects;
}

async function firstManifest(folders: string[]): Promise<Manifest | null> {
  for (const folder of folders) {
    const manifest = await manifestIn(folder);

    if (manifest) {
      return manifest;
    }
  }

  return null;
}

// The folders of a checkout with an ace.yaml Git tracks or would add. A listing that fails must not
// read as no projects.
async function projectPaths(git: Pick<Git, 'buildFiles'>, checkout: string): Promise<string[]> {
  const files = (await git.buildFiles(checkout)) ?? reject('git_failed');
  // A tracked entry is `<mode> <object> <stage>\t<path>`.
  const tracked = files.tracked.map((entry) => entry.slice(entry.indexOf('\t') + 1));

  return [...tracked, ...files.changed]
    .filter((path) => basename(path) === 'ace.yaml')
    .map((path) => dirname(path));
}

// The Compose project names Docker has containers, networks or volumes under.
async function dockerStacks(
  inspection: Pick<DockerInspection, 'listByLabel'>,
): Promise<Set<string>> {
  const stacks = new Set<string>();

  for (const kind of ['container', 'network', 'volume'] as const) {
    for (const object of await inspection.listByLabel(kind, stackLabel)) {
      const labels = kind === 'container' ? object.Config?.Labels : object.Labels;
      const stack = labels?.[stackLabel];

      if (stack) {
        stacks.add(stack);
      }
    }
  }

  return stacks;
}
