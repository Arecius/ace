import { Rejection } from '@/core/operation.ts';
import type { DoctorOutput } from '@/diagnostics/doctorOutput.ts';
import { refusalOr } from '@/diagnostics/lib/refusalOr.ts';
import {
  collectUnknown,
  type Folder,
  type Objects,
  ownerOfStack,
  type Owners,
  unknownStacks,
} from '@/diagnostics/lib/stacks.ts';
import type { DockerInspection } from '@/docker/docker.ts';
import { ListNetworksByLabel } from '@/docker/operations/listNetworksByLabel.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import type { ResolveOutput } from '@/projects/operations/resolve.ts';

type Project = NonNullable<DoctorOutput['project']>;
type Selected = Pick<ResolveOutput, 'workspaceName' | 'workspaceRoot' | 'composeProject'>;

const listings = { volume: ListVolumesByLabel, network: ListNetworksByLabel };

// Stacks of this project's name shape with no container and no folder that holds a workspace:
// nothing on their volumes and networks says whose they are.
export async function unownedStacks(
  inspection: DockerInspection,
  folders: Folder[],
  owners: Owners,
  selected: Selected,
): Promise<Project['ownerUnknown']> {
  const existing = await existingStacks(owners.project, folders, selected);
  let objects: Objects = new Map();

  for (const kind of ['volume', 'network'] as const) {
    const listed = await refusalOr(
      listings[kind].execute({ inspection, label: 'com.docker.compose.project' }),
    );

    objects = await collectUnknown(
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
async function existingStacks(
  project: string,
  folders: Folder[],
  selected: Selected,
): Promise<Set<string>> {
  const existing = new Set<string>();

  for (const { name, path } of folders) {
    const stackName = await refusalOr(stackNameOf(project, name, path, selected));

    if (!(stackName instanceof Rejection)) {
      existing.add(stackName);
    }
  }

  return existing;
}

async function stackNameOf(
  project: string,
  workspace: string,
  path: string,
  selected: Selected,
): Promise<string> {
  const folder = await canonical(path);

  return workspace === selected.workspaceName && folder === selected.workspaceRoot
    ? selected.composeProject
    : FetchComposeName.execute({ project, workspace, folder });
}
