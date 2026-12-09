import { Rejection } from '@/core/operation.ts';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import { refusalOr } from '@/diagnostics/lib/refusalOr.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName } from '@/projects/lib/composeName.ts';
import type { OtherCheckouts } from '@/projects/queries/otherCheckouts.ts';
import { stackOwner, type StackOwner, newestCreation } from '@/workspaces/lib/stackOwner.ts';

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

type Objects = Map<string, Held>;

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

export function collectUnknown(
  objects: Objects,
  listed: Inspection[],
  kind: 'volume' | 'network',
  existing: Set<string>,
  directories: Map<string, string[]>,
  ownerOf: (stack: string) => string,
): Objects {
  const collected = new Map(objects);

  for (const object of listed) {
    const stack = object.Labels?.['com.docker.compose.project'];

    if (stack && !existing.has(stack) && !directories.has(stack) && ownerOf(stack) === 'unknown') {
      const held = collected.get(stack) ?? { volumes: [], networks: [] };
      const key = kind === 'volume' ? 'volumes' : 'networks';
      collected.set(stack, { ...held, [key]: [...held[key], object] });
    }
  }

  return collected;
}

// The stacks that are this checkout's leftovers, with what `down` leaves of each.
export async function leftoverStacks(
  inspection: DockerInspection,
  owners: Owners,
): Promise<Project['orphans']> {
  const orphans: Project['orphans'] = [];

  for (const [composeProject, ranFrom] of [...owners.directories].sort()) {
    if (ownerOfStack(composeProject, owners) === 'leftover') {
      // `down` leaves a stack's volumes; they are listed by the same Compose project label.
      const owned = await refusalOr(
        inspection.listByLabel('volume', `com.docker.compose.project=${composeProject}`),
      );

      const volumes = (owned instanceof Rejection ? [] : owned).flatMap((volume) =>
        volume.Name ? [volume.Name] : [],
      );

      orphans.push({
        composeProject,
        containers: ranFrom.length,
        command: `docker compose --project-name ${composeProject} down --remove-orphans`,
        volumes,
        deleteDataCommand: volumes.length ? `docker volume rm ${volumes.join(' ')}` : null,
      });
    }
  }

  return orphans;
}

// Stacks of this project's name shape with no container and no folder that holds a workspace:
// nothing on their volumes and networks says whose they are.
export async function unownedStacks(
  inspection: DockerInspection,
  folders: Folder[],
  owners: Owners,
): Promise<Project['ownerUnknown']> {
  const existing = await existingStacks(owners.project, folders);
  let objects: Objects = new Map();

  for (const kind of ['volume', 'network'] as const) {
    const listed = await refusalOr(inspection.listByLabel(kind, 'com.docker.compose.project'));

    objects = collectUnknown(
      objects,
      listed instanceof Rejection ? [] : listed,
      kind,
      existing,
      owners.directories,
      (stack) => ownerOfStack(stack, owners),
    );
  }

  return unknownStacks(objects);
}

// The names of the stacks of these folders.
async function existingStacks(project: string, folders: Folder[]): Promise<Set<string>> {
  const existing = new Set<string>();

  for (const { name, path } of folders) {
    const stackName = await refusalOr(stackNameOf(project, name, path));

    if (!(stackName instanceof Rejection)) {
      existing.add(stackName);
    }
  }

  return existing;
}

async function stackNameOf(project: string, workspace: string, path: string): Promise<string> {
  return composeProjectName({ project, workspace, folder: await canonical(path) });
}

function ownerOfStack(stack: string, owners: Owners): StackOwner {
  const { project, directories, workspacesRoot: root, heldFolders, others } = owners;

  return stackOwner({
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
