import { newestCreation } from '@/core/newestCreation.ts';
import type { DockerInspection, Inspection } from '@/docker/docker.ts';
import { ListContainersByLabel } from '@/docker/operations/listContainersByLabel.ts';
import { ListImagesByLabel } from '@/docker/operations/listImagesByLabel.ts';
import { ListNetworksByLabel } from '@/docker/operations/listNetworksByLabel.ts';
import { ListVolumesByLabel } from '@/docker/operations/listVolumesByLabel.ts';
import { FetchComposeNameMatch } from '@/projects/operations/fetchComposeNameMatch.ts';
import type { OtherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';
import { identity, imageNames } from '@/workspaces/lib/dockerNames.ts';
import type { OnlyVolumes, PrunedStack } from '@/workspaces/operations/prune.ts';
import { stackOwner, type StackOwner } from '@/workspaces/lib/stackOwner.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

type UnusedStacksInput = {
  inspection: DockerInspection;
  volumes: boolean;
  images: boolean;
  project: string;
  own: Set<string>;
  heldFolders: Set<string>;
  workspacesRoot: string;
  others: OtherCheckouts;
};

type Kind = 'container' | 'network' | 'volume' | 'image';

const listings = {
  container: ListContainersByLabel,
  network: ListNetworksByLabel,
  volume: ListVolumesByLabel,
  image: ListImagesByLabel,
};

// Every object of this project's shape, grouped by stack, for each kind.
type Held = Record<Kind, Map<string, Inspection[]>>;

// The stacks `stackOwner` calls this checkout's leftovers, then those of unknown owner, with what
// each one holds; and the unknown ones that hold only volumes the flags leave.
export async function unusedStacks(
  input: UnusedStacksInput,
): Promise<{ unused: PrunedStack[]; onlyVolumes: OnlyVolumes[] }> {
  const { inspection, project, images } = input;
  const held = await heldObjects(inspection, project, images);
  const leftovers: PrunedStack[] = [];
  const unknown: PrunedStack[] = [];
  const onlyVolumes: OnlyVolumes[] = [];

  const names = new Set([
    ...held.container.keys(),
    ...held.network.keys(),
    ...held.volume.keys(),
    ...held.image.keys(),
  ]);

  for (const composeProject of [...names].sort()) {
    const owner = await ownerOf(input, held, composeProject);

    if (owner === 'leftover') {
      leftovers.push(leftoverStack(input, held, composeProject));
    } else if (owner === 'unknown') {
      const stack = unknownStack(input, held, composeProject);

      if (stack.networks.length || stack.volumes.length || stack.images.length) {
        unknown.push(stack);
      } else if (stack.keptVolumes?.length) {
        onlyVolumes.push({
          composeProject,
          volumes: stack.keptVolumes,
          measured: stack.measured ?? null,
        });
      }
    }
  }

  return { unused: [...leftovers, ...unknown], onlyVolumes };
}

// What Docker holds of this project's shape; images only when they are asked for.
async function heldObjects(
  inspection: DockerInspection,
  project: string,
  withImages: boolean,
): Promise<Held> {
  const container = await byStack(inspection, 'container', project);
  const network = await byStack(inspection, 'network', project);
  const volume = await byStack(inspection, 'volume', project);

  const image = withImages
    ? await byStack(inspection, 'image', project)
    : new Map<string, Inspection[]>();

  return { container, network, volume, image };
}

// A stack of a held folder is never listed, whatever its containers say.
async function ownerOf(
  input: UnusedStacksInput,
  held: Held,
  composeProject: string,
): Promise<StackOwner> {
  const { project, own, heldFolders, workspacesRoot: root, others } = input;

  if (own.has(composeProject)) {
    return 'foreign';
  }

  const running = held.container.get(composeProject) ?? [];

  return stackOwner({
    project,
    stack: composeProject,
    workingDirectories: running.flatMap(
      (container) => container.Config?.Labels?.[directoryLabel] ?? [],
    ),
    workspacesRoot: root,
    heldFolders,
    others,
  });
}

// A stack of this checkout's removed workspace: its containers still ran from the folder.
function leftoverStack(input: UnusedStacksInput, held: Held, composeProject: string): PrunedStack {
  const { volumes: withVolumes } = input;
  const running = held.container.get(composeProject) ?? [];

  return {
    composeProject,
    owner: 'leftover',
    folder: running[0].Config?.Labels?.[directoryLabel] ?? null,
    containers: running.map(identity),
    networks: (held.network.get(composeProject) ?? []).map(identity),
    volumes: withVolumes ? volumesOf(held, composeProject) : [],
    images: (held.image.get(composeProject) ?? []).flatMap(imageNames),
  };
}

// A stack with no container: nothing says which checkout made it. Its volumes stay unless asked.
function unknownStack(input: UnusedStacksInput, held: Held, composeProject: string): PrunedStack {
  const { volumes: withVolumes } = input;
  const heldVolumes = volumesOf(held, composeProject);

  const measured = newestCreation([
    ...(held.volume.get(composeProject) ?? []).map((object) => object.CreatedAt),
    ...(held.network.get(composeProject) ?? []).map((object) => object.Created),
  ]);

  return {
    composeProject,
    owner: 'unknown',
    folder: null,
    measured,
    containers: [],
    networks: (held.network.get(composeProject) ?? []).map(identity),
    volumes: withVolumes ? heldVolumes : [],
    keptVolumes: withVolumes ? [] : heldVolumes,
    images: (held.image.get(composeProject) ?? []).flatMap(imageNames),
  };
}

function volumesOf(held: Held, composeProject: string): string[] {
  return (held.volume.get(composeProject) ?? []).map(identity);
}

// Every object of this project's shape, grouped by stack.
async function byStack(
  inspection: DockerInspection,
  kind: Kind,
  project: string,
): Promise<Map<string, Inspection[]>> {
  const listed = await listings[kind].execute({ inspection, label: stackLabel });
  const grouped = new Map<string, Inspection[]>();

  for (const object of listed) {
    const labels =
      (kind === 'container' || kind === 'image' ? object.Config?.Labels : object.Labels) ?? {};

    const stack = labels[stackLabel];

    if (stack && (await FetchComposeNameMatch.execute({ project, stack })).workspacePart !== null) {
      grouped.set(stack, [...(grouped.get(stack) ?? []), object]);
    }
  }

  return grouped;
}
