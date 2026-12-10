import { newestCreation } from '@/core/newestCreation.ts';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import type { Inspection } from '@/docker/docker.ts';
import type { OtherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';
import type { StackOwner } from '@/workspaces/lib/stackOwner.ts';
import { FetchStackOwner } from '@/workspaces/operations/fetchStackOwner.ts';

type Project = NonNullable<DoctorOutput['project']>;

export type Folder = { name: string; path: string };

// What tells whose a stack is: the project, the folders its containers ran from, where this
// checkout's workspaces live and the folders there that still hold a workspace.
export type Owners = {
  project: string;
  directories: Map<string, string[]>;
  workspacesRoot: string;
  heldFolders: Set<string>;
  others: OtherCheckouts;
};

type Held = { volumes: Inspection[]; networks: Inspection[] };

export type Objects = Map<string, Held>;

const workingDirectoryLabel = 'com.docker.compose.project.working_dir';

export function workingDirectories(containers: Inspection[]): Map<string, string[]> {
  const directories = new Map<string, string[]>();

  for (const container of containers) {
    const labels = container.Config?.Labels ?? {};
    const stack = labels['com.docker.compose.project'];
    const ranFrom = labels[workingDirectoryLabel];

    if (stack) {
      directories.set(stack, [...(directories.get(stack) ?? []), ...(ranFrom ? [ranFrom] : [])]);
    }
  }

  return directories;
}

export function unknownStacks(objects: Objects): Project['ownerUnknown'] {
  return [...objects].sort(byStackName).map(unknownStack);
}

export async function collectUnknown(
  objects: Objects,
  listed: Inspection[],
  kind: 'volume' | 'network',
  existing: Set<string>,
  directories: Map<string, string[]>,
  ownerOf: (stack: string) => Promise<StackOwner>,
): Promise<Objects> {
  const collected = new Map(objects);

  for (const object of listed) {
    const stack = object.Labels?.['com.docker.compose.project'];

    if (
      stack &&
      !existing.has(stack) &&
      !directories.has(stack) &&
      (await ownerOf(stack)) === 'unknown'
    ) {
      const held = collected.get(stack) ?? { volumes: [], networks: [] };
      const key = kind === 'volume' ? 'volumes' : 'networks';
      collected.set(stack, { ...held, [key]: [...held[key], object] });
    }
  }

  return collected;
}

export function ownerOfStack(stack: string, owners: Owners): Promise<StackOwner> {
  const { project, directories, workspacesRoot: root, heldFolders, others } = owners;

  return FetchStackOwner.execute({
    project,
    stack,
    workingDirectories: directories.get(stack) ?? [],
    workspacesRoot: root,
    heldFolders,
    others,
  });
}

function byStackName([left]: [string, unknown], [right]: [string, unknown]): number {
  return left.localeCompare(right);
}

// What one unowned stack holds: its volumes and networks by name, and how old the newest is.
function unknownStack([composeProject, { volumes, networks }]: [
  string,
  Held,
]): Project['ownerUnknown'][number] {
  const volumeNames = volumes.flatMap(({ Name }) => (Name ? [Name] : [])).sort();
  const networkNames = networks.flatMap(({ Name }) => (Name ? [Name] : [])).sort();

  return {
    composeProject,
    volumes: volumeNames,
    networks: networkNames,
    measured: newestCreation([
      ...volumes.map((v) => v.CreatedAt),
      ...networks.map((n) => n.Created),
    ]),
  };
}
