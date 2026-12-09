import { Rejection } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName, hasComposeNameShape } from '@/projects/lib/composeName.ts';
import { workspacesRoot } from '@/projects/marker.ts';
import { listHeldFolders, workspaceFolder } from '@/projects/namedWorkspaces.ts';
import { checkoutOf } from '@/projects/ownCheckout.ts';
import type { OtherCheckouts } from '@/projects/queries/otherCheckouts.ts';
import type { Select } from '@/projects/operations/select.ts';
import { identity, imageNames } from '@/workspaces/lib/dockerNames.ts';
import type { OnlyVolumes, PrunedStack } from '@/workspaces/operations/prune.ts';
import { newestCreation, stackOwner, type StackOwner } from '@/workspaces/lib/stackOwner.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

type OwnStacksInput = Pick<Awaited<ReturnType<typeof Select.execute>>, 'manifest' | 'projectRoot'>;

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

// Every object of this project's shape, grouped by stack, for each kind.
type Held = Record<Kind, Map<string, Inspection[]>>;

// The stacks never pruned: this checkout's default workspace and every folder under its workspaces
// root that still holds a workspace.
export async function ownStacks(input: OwnStacksInput): Promise<{
  stacks: Set<string>;
  heldFolders: Set<string>;
}> {
  const { manifest, projectRoot } = input;
  const held = await listHeldFolders({ manifest, projectRoot });
  const own = new Set<string>();

  for (const [workspace, folder] of await workspaceFolders(input, held)) {
    try {
      own.add(
        await composeProjectName({
          project: manifest.project.id,
          workspace,
          folder: await canonical(folder),
        }),
      );
    } catch (error) {
      // A workspace whose name gives no stack name has no stack to protect.
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return { stacks: own, heldFolders: new Set(held) };
}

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
    const owner = ownerOf(input, held, composeProject);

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

// The default workspace and each held folder, with its path.
async function workspaceFolders(
  input: OwnStacksInput,
  held: string[],
): Promise<[string, string][]> {
  const { manifest, projectRoot } = input;
  const root = await workspacesRoot(manifest, projectRoot);
  const { projectPath } = await checkoutOf(manifest, projectRoot);

  return [
    ['default', projectRoot],
    ...(await Promise.all(
      held.map(
        async (name): Promise<[string, string]> => [
          name,
          await workspaceFolder(root, name, projectPath),
        ],
      ),
    )),
  ];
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
function ownerOf(input: UnusedStacksInput, held: Held, composeProject: string): StackOwner {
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
  const listed = await inspection.listByLabel(kind, stackLabel);
  const grouped = new Map<string, Inspection[]>();

  for (const object of listed) {
    const labels =
      (kind === 'container' || kind === 'image' ? object.Config?.Labels : object.Labels) ?? {};

    const stack = labels[stackLabel];

    if (stack && hasComposeNameShape(project, stack)) {
      grouped.set(stack, [...(grouped.get(stack) ?? []), object]);
    }
  }

  return grouped;
}
