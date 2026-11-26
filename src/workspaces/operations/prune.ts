import { join } from '@std/path';
import { operation, Rejection, rejectTool, rejectWith } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { composeProjectName, hasComposeNameShape } from '@/projects/compose-name.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { Release } from '@/volumes/operations/release.ts';
import { Select } from '@/projects/operations/select.ts';
import { newestCreation, stackOwner } from '@/workspaces/stack-owner.ts';

type PruneInput = {
  docker: Docker;
  inspection: DockerInspection;
  directory: string;
  // Also delete volumes, as `docker system prune --volumes` does.
  volumes: boolean;
  // Also delete the stacks' built images, as `docker system prune -a` deletes unused ones.
  images: boolean;
  // False lists what would go and removes nothing.
  apply: boolean;
  // The user saw the listing and said yes; removing anything needs it.
  confirmed: boolean;
  // With `apply`: the stacks the user was shown. Only these go, and only while each is as shown;
  // without it, whatever is unused when the call runs.
  shown?: PrunedStack[];
};

export type PrunedStack = {
  composeProject: string;
  // `leftover`: containers that ran from a folder of a removed workspace of this checkout.
  // `unknown`: no container, so nothing says which checkout made it.
  owner: 'leftover' | 'unknown';
  // The folder its containers ran from, now gone; null when no container is left to say.
  folder: string | null;
  // Unknown owner only: the newest creation time of its volumes and networks (ISO), null when
  // Docker gave none.
  measured?: string | null;
  containers: string[];
  networks: string[];
  volumes: string[];
  // Unknown owner only: the volumes it holds and this call leaves, because `volumes` was not given.
  keptVolumes?: string[];
  // Image tags, or the image ID when it has none.
  images: string[];
};

// A stack of unknown owner that holds nothing but volumes, which stay without `volumes`.
export type OnlyVolumes = { composeProject: string; volumes: string[]; measured: string | null };

// `skipped` names the shown stacks that changed since, or went, and were left alone; absent when
// none. `onlyVolumes` names the stacks left out because only their volumes are there; absent when
// none.
export type PruneOutput = {
  stacks: PrunedStack[];
  skipped?: string[];
  onlyVolumes?: OnlyVolumes[];
};

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

/**
 * Workspaces.Prune: lists, and with `confirmed` removes, everything of this project that no live
 * workspace of this checkout owns, as `docker system prune` does: the safeguard is the listing and
 * the yes. Two kinds, kept apart (`stackOwner` tells them):
 *   - `leftover`: a stack with containers that ran from a folder under this checkout's workspaces
 *     root whose workspace is gone.
 *   - `unknown`: a stack with no container (volumes, networks, with `images` built images): nothing
 *     on it says which checkout made it, so it may be another clone's.
 * Each goes with its networks, with `volumes` its volumes and with `images` its built images; an
 * unknown stack with nothing but volumes, and no `volumes`, is not listed and is named in
 * `onlyVolumes`. A stack with containers that ran anywhere else, and every stack of this checkout's
 * live workspaces, is never taken. Stacks are told apart by Compose's project label, and only names
 * of this project's shape count. A refusal of the project selection or of Docker's listings passes
 * through.
 *
 * @returns The stacks that go, or with `apply` the ones that went.
 * @error `confirmation_required`: there are stacks to remove and `confirmed` was not given; the
 *   field `prune` lists them.
 * @error `docker_remove_failed`: Docker refused to remove an object of a stack.
 */
export const Prune = operation({
  name: 'Workspaces.Prune',
  validate,

  async process({ docker, volumes, apply }: PruneInput, { project, stacks, skipped, onlyVolumes }) {
    const notes = {
      ...(skipped.length ? { skipped } : {}),
      ...(onlyVolumes.length ? { onlyVolumes } : {}),
    };

    if (!apply || !stacks.length) {
      return { stacks, ...notes };
    }

    for (const stack of stacks) {
      await remove(docker, stack);
    }

    // A seed snapshot that no remaining workspace uses goes with the volumes.
    if (volumes) {
      const { notRemoved } = await Release.execute({ docker, projectId: project });

      if (notRemoved.length) {
        return { stacks, ...notes, volumesNotRemoved: notRemoved };
      }
    }

    return { stacks, ...notes };
  },
});

async function validate({
  inspection,
  directory,
  volumes,
  images,
  apply,
  confirmed,
  shown,
}: PruneInput) {
  const { manifest, projectRoot } = await Select.execute({ directory });
  const project = manifest.project.id;
  const own = await ownStacks({ manifest, projectRoot });

  const { unused, onlyVolumes } = await unusedStacks({
    inspection,
    project,
    own: own.stacks,
    validWorkspaces: own.named,
    workspacesRoot: workspacesRoot(manifest, projectRoot),
    volumes,
    images,
  });

  const { stacks, skipped } =
    apply && shown ? onlyShown(shown, unused) : { stacks: unused, skipped: [] };

  if (apply && stacks.length && !confirmed) {
    return rejectWith('confirmation_required', { prune: stacks });
  }

  return { project, stacks, skipped, onlyVolumes };
}

// What the user was shown, as long as each stack is still unused in the same way; a stack that
// went, or that now has containers where it had none (or the reverse), is left alone. Objects
// that appeared in a shown stack since are not removed, those that went are not asked for.
function onlyShown(shown: PrunedStack[], unused: PrunedStack[]) {
  const stacks: PrunedStack[] = [];
  const skipped: string[] = [];
  const still = (ids: string[], current: string[]) => ids.filter((id) => current.includes(id));

  for (const stack of shown) {
    const now = unused.find(({ composeProject }) => composeProject === stack.composeProject);

    if (!now || now.folder !== stack.folder || now.owner !== stack.owner) {
      skipped.push(stack.composeProject);
    } else {
      stacks.push({
        ...stack,
        containers: still(stack.containers, now.containers),
        networks: still(stack.networks, now.networks),
        volumes: still(stack.volumes, now.volumes),
        ...(stack.keptVolumes
          ? { keptVolumes: still(stack.keptVolumes, now.keptVolumes ?? []) }
          : {}),
        images: still(stack.images, now.images),
      });
    }
  }

  return { stacks, skipped };
}

// This checkout's default workspace and its named ones: never pruned.
async function ownStacks({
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
async function unusedStacks({
  inspection,
  project,
  own,
  validWorkspaces,
  workspacesRoot: root,
  volumes: withVolumes,
  images: withImages,
}: Pick<PruneInput, 'inspection' | 'volumes' | 'images'> & {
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

async function remove(docker: Docker, stack: PrunedStack): Promise<void> {
  const steps: [string[], string[]][] = [
    [['rm', '--force'], stack.containers],
    [['network', 'rm'], stack.networks],
    [['volume', 'rm'], stack.volumes],
    [['image', 'rm'], stack.images],
  ];

  for (const [argv, ids] of steps) {
    await removeAll(docker, argv, ids);
  }
}

async function removeAll(docker: Docker, argv: string[], ids: string[]): Promise<void> {
  for (const id of ids) {
    const removed = await docker.command([...argv, id]);

    if (!processSucceeded(removed)) {
      rejectTool('docker', 'docker_remove_failed', removed);
    }
  }
}

function identity(object: Inspection): string {
  return (object.Name ?? object.Id ?? '').replace(/^\//, '');
}

function imageNames(object: Inspection): string[] {
  return object.RepoTags?.length ? object.RepoTags : [object.Id ?? ''];
}
