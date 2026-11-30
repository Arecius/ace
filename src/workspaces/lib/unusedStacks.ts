import { join } from '@std/path';
import { Rejection } from '@/core/operation.ts';
import type { DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { composeProjectName, hasComposeNameShape } from '@/projects/composeName.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import type { Select } from '@/projects/operations/select.ts';
import { identity, imageNames } from '@/workspaces/lib/dockerNames.ts';
import type { OnlyVolumes, PrunedStack } from '@/workspaces/operations/prune.ts';
import { newestCreation, stackOwner } from '@/workspaces/stackOwner.ts';

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

// This checkout's default workspace and its named ones: never pruned.
export async function ownStacks({
  manifest,
  projectRoot,
}: Pick<Awaited<ReturnType<typeof Select.execute>>, 'manifest' | 'projectRoot'>): Promise<{
  stacks: Set<string>;
  named: Set<string>;
}> {
  const named = await listNamedWorkspaces({ manifest, projectRoot });

  const folders: [string, string][] = [
    ['default', projectRoot],
    ...named.map((name): [string, string] => [
      name,
      join(workspacesRoot(manifest, projectRoot), name),
    ]),
  ];

  const own = new Set<string>();

  for (const [workspace, folder] of folders) {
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

  return { stacks: own, named: new Set(named) };
}

// The stacks `stackOwner` calls this checkout's leftovers, then those of unknown owner, with what
// each one holds; and the unknown ones that hold only volumes the flags leave.
export async function unusedStacks({
  inspection,
  project,
  own,
  validWorkspaces,
  workspacesRoot: root,
  volumes: withVolumes,
  images: withImages,
}: {
  inspection: DockerInspection;
  volumes: boolean;
  images: boolean;
  project: string;
  own: Set<string>;
  validWorkspaces: Set<string>;
  workspacesRoot: string;
}): Promise<{ unused: PrunedStack[]; onlyVolumes: OnlyVolumes[] }> {
  const containers = await byStack(inspection, 'container', project);
  const networks = await byStack(inspection, 'network', project);
  const volumes = await byStack(inspection, 'volume', project);

  const images = withImages
    ? await byStack(inspection, 'image', project)
    : new Map<string, Inspection[]>();

  const leftovers: PrunedStack[] = [];
  const unknown: PrunedStack[] = [];
  const onlyVolumes: OnlyVolumes[] = [];

  const names = new Set([
    ...containers.keys(),
    ...networks.keys(),
    ...volumes.keys(),
    ...images.keys(),
  ]);

  for (const composeProject of [...names].sort()) {
    const running = containers.get(composeProject) ?? [];

    // This checkout's live workspaces are never listed, whatever their containers say.
    const owner = own.has(composeProject)
      ? 'foreign'
      : stackOwner({
          project,
          stack: composeProject,
          workingDirectories: running.flatMap(
            (container) => container.Config?.Labels?.[directoryLabel] ?? [],
          ),
          workspacesRoot: root,
          validWorkspaces,
        });

    const heldNetworks = (networks.get(composeProject) ?? []).map(identity);
    const heldVolumes = (volumes.get(composeProject) ?? []).map(identity);
    const heldImages = (images.get(composeProject) ?? []).flatMap(imageNames);

    if (owner === 'leftover') {
      leftovers.push({
        composeProject,
        owner,
        folder: running[0].Config?.Labels?.[directoryLabel] ?? null,
        containers: running.map(identity),
        networks: heldNetworks,
        volumes: withVolumes ? heldVolumes : [],
        images: heldImages,
      });
    } else if (owner === 'unknown') {
      const measured = newestCreation([
        ...(volumes.get(composeProject) ?? []).map((object) => object.CreatedAt),
        ...(networks.get(composeProject) ?? []).map((object) => object.Created),
      ]);

      const stack: PrunedStack = {
        composeProject,
        owner,
        folder: null,
        measured,
        containers: [],
        networks: heldNetworks,
        volumes: withVolumes ? heldVolumes : [],
        keptVolumes: withVolumes ? [] : heldVolumes,
        images: heldImages,
      };

      if (stack.networks.length || stack.volumes.length || stack.images.length) {
        unknown.push(stack);
      } else if (heldVolumes.length) {
        onlyVolumes.push({ composeProject, volumes: heldVolumes, measured });
      }
    }
  }

  return { unused: [...leftovers, ...unknown], onlyVolumes };
}

// Every object of this project's shape, grouped by stack.
async function byStack(
  inspection: DockerInspection,
  kind: 'container' | 'network' | 'volume' | 'image',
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
