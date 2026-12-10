import { operation, Rejection } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/docker/docker.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { canonical, exists } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { workspacesRoot } from '@/projects/queries/workspacesRoot.ts';
import { listNamedWorkspaces } from '@/projects/queries/listNamedWorkspaces.ts';
import { workspaceFolder } from '@/projects/queries/workspaceFolder.ts';
import { checkoutOf } from '@/projects/queries/checkoutOf.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';
import { Select } from '@/projects/operations/select.ts';

type ListInput = { inspection: DockerInspection; directory: string };

export type WorkspaceEntry = {
  name: string;
  path: string;
  // `unknown` when Docker could not be asked.
  stack: 'running' | 'stopped' | 'none' | 'unknown';
};

// The selected workspace and the folder of each workspace, `default` first.
type Loaded = {
  selected: ResolveOutput;
  folders: { name: string; path: string }[];
};

/**
 * Workspaces.List: `default` plus the named workspaces found next to the project, each with what
 * Docker holds. A worktree another project of the repository made is one of them when it holds this
 * project's folder. It raises no identifier of its own: a refusal of the project selection, of the
 * workspace listing or of a stack's name passes through.
 *
 * @returns One entry per workspace, `default` first.
 */
export const List = operation({
  name: 'Workspaces.List',
  validate,
  process,
});

async function validate(input: ListInput): Promise<Loaded> {
  const { directory } = input;
  const selected = await Select.execute({ directory });
  const { manifest, projectRoot } = selected;
  const named = await listNamedWorkspaces({ manifest, projectRoot });
  const root = await workspacesRoot(manifest, projectRoot);
  const { projectPath } = await checkoutOf(manifest, projectRoot);

  const folders = [{ name: 'default', path: projectRoot }];

  // A worktree another project of the repository made, on a branch without this project's folder,
  // holds no workspace of this one.
  for (const name of named) {
    const path = await workspaceFolder(root, name, projectPath);

    if (await exists(path)) {
      folders.push({ name, path });
    }
  }

  return { selected, folders };
}

async function process(input: ListInput, loaded: Loaded): Promise<WorkspaceEntry[]> {
  const { inspection } = input;
  const { selected, folders } = loaded;
  const project = selected.manifest.project.id;
  const entries: WorkspaceEntry[] = [];

  for (const { name, path } of folders) {
    const folder = await canonical(path);

    const composeProject =
      name === selected.workspaceName && folder === selected.workspaceRoot
        ? selected.composeProject
        : await FetchComposeName.execute({ project, workspace: name, folder });

    const containers = await containersOf(inspection, composeProject);

    entries.push({ name, path, stack: stackState(containers) });
  }

  return entries;
}

// What Docker holds for a stack, from its containers; unknown when Docker could not be asked.
function stackState(containers: Inspection[] | null): WorkspaceEntry['stack'] {
  if (!containers) {
    return 'unknown';
  }

  if (!containers.length) {
    return 'none';
  }

  return containers.some((container) => container.State?.Status === 'running')
    ? 'running'
    : 'stopped';
}

// The containers of a stack; null when Docker could not be asked.
async function containersOf(
  inspection: DockerInspection,
  composeProject: string,
): Promise<Inspection[] | null> {
  try {
    return await ListContainersByLabel.execute({
      inspection,
      label: 'com.docker.compose.project',
      value: composeProject,
    });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}
