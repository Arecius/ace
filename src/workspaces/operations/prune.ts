import { join } from '@std/path';
import { attempt, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { composeProjectName, hasComposeNameShape } from '@/projects/compose-name.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { releaseSeeds } from '@/volumes/seed-cleanup.ts';
import { createSelect } from '@/projects/operations/select.ts';

type PruneInput = {
  directory: string;
  // Also delete volumes, as `docker system prune --volumes` does.
  volumes: boolean;
  // Also delete the stacks' built images, as `docker system prune -a` deletes unused ones.
  images: boolean;
  // False lists what would go and removes nothing.
  apply: boolean;
};

export type PrunedStack = {
  composeProject: string;
  // The folder its containers ran from, now gone; null when no container is left to say.
  folder: string | null;
  containers: string[];
  networks: string[];
  volumes: string[];
  // Image tags, or the image ID when it has none.
  images: string[];
};

export type PruneOutput = { stacks: PrunedStack[] };

const stackLabel = 'com.docker.compose.project';
const directoryLabel = 'com.docker.compose.project.working_dir';

function identity(object: Inspection): string {
  return (object.Name ?? object.Id ?? '').replace(/^\//, '');
}

function imageNames(object: Inspection): string[] {
  return object.RepoTags?.length ? object.RepoTags : [object.Id ?? ''];
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);

    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}

// Removes what no workspace of this project uses any more, wherever its checkout was:
//   - a stack with containers whose folder (Compose's working-directory label) is gone;
//   - the networks of a stack that has no container left and is not a workspace of this checkout,
//     and with `volumes` its volumes too; with `images` both kinds also lose their built images. Nothing records where such a stack ran, so a checkout elsewhere
//     that is only `down` looks the same: the listing is shown before anything goes.
// Stacks are told apart by Compose's project label, and only names of this project's shape count.
export function createPrune({
  docker,
  inspection,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  trace: Trace;
}) {
  const Select = createSelect({ trace });

  // This checkout's default workspace and its named ones: never pruned.
  async function ownStacks(
    selected: OperationResult<Awaited<ReturnType<typeof Select.execute>>>,
  ): Promise<OperationResult<Set<string>>> {
    if (!selected.success) {
      return selected;
    }

    const { manifest, projectRoot } = selected.data;
    const named = await attempt(trace, () => listNamedWorkspaces({ manifest, projectRoot }));

    if (!named.success) {
      return named;
    }

    const folders: [string, string][] = [
      ['default', projectRoot],
      ...named.data.map((name): [string, string] => [
        name,
        join(workspacesRoot(manifest, projectRoot), name),
      ]),
    ];

    const own = new Set<string>();

    for (const [workspace, folder] of folders) {
      const name = await attempt(trace, async () =>
        composeProjectName({
          project: manifest.project.id,
          workspace,
          folder: await canonical(folder),
        }),
      );

      if (name.success) {
        own.add(name.data);
      }
    }

    return succeed(own);
  }

  // Every object of this project's shape, grouped by stack.
  async function byStack(
    kind: 'container' | 'network' | 'volume' | 'image',
    project: string,
  ): Promise<OperationResult<Map<string, Inspection[]>>> {
    const listed = await inspection.listByLabel(kind, stackLabel);

    if (!listed.success) {
      return listed;
    }

    const grouped = new Map<string, Inspection[]>();

    for (const object of listed.data) {
      const labels =
        (kind === 'container' || kind === 'image' ? object.Config?.Labels : object.Labels) ?? {};

      const stack = labels[stackLabel];

      if (stack && hasComposeNameShape(project, stack)) {
        grouped.set(stack, [...(grouped.get(stack) ?? []), object]);
      }
    }

    return succeed(grouped);
  }

  async function removeAll(argv: string[], ids: string[]): Promise<OperationResult<void>> {
    for (const id of ids) {
      const removed = await docker.command([...argv, id]);

      if (!removed.success) {
        return removed;
      }

      if (!processSucceeded(removed.data)) {
        return toolFailure('docker', 'docker_remove_failed', removed.data);
      }
    }

    return succeed(undefined);
  }

  async function remove(stack: PrunedStack): Promise<OperationResult<void>> {
    const steps: [string[], string[]][] = [
      [['rm', '--force'], stack.containers],
      [['network', 'rm'], stack.networks],
      [['volume', 'rm'], stack.volumes],
      [['image', 'rm'], stack.images],
    ];

    for (const [argv, ids] of steps) {
      const done = await removeAll(argv, ids);

      if (!done.success) {
        return done;
      }
    }

    return succeed(undefined);
  }

  return operation<PruneInput, PruneOutput>('Workspaces.Prune', trace, async (input) => {
    const selected = await attempt(trace, () => Select.execute({ directory: input.directory }));

    if (!selected.success) {
      return selected;
    }

    const project = selected.data.manifest.project.id;
    const own = await ownStacks(selected);

    if (!own.success) {
      return own;
    }

    const containers = await byStack('container', project);

    if (!containers.success) {
      return containers;
    }

    const networks = await byStack('network', project);

    if (!networks.success) {
      return networks;
    }

    const volumes = await byStack('volume', project);

    if (!volumes.success) {
      return volumes;
    }

    const images = input.images ? await byStack('image', project) : succeed(new Map());

    if (!images.success) {
      return images;
    }

    const names = new Set([
      ...containers.data.keys(),
      ...networks.data.keys(),
      ...(input.volumes ? volumes.data.keys() : []),
      ...images.data.keys(),
    ]);

    const stacks: PrunedStack[] = [];

    for (const composeProject of [...names].sort()) {
      const running = containers.data.get(composeProject) ?? [];
      const [first] = running;
      const folder = first?.Config?.Labels?.[directoryLabel] ?? null;

      // A stack with containers stays while its folder is there. One without containers is only
      // networks, or volumes when they were asked for: what is left of a stack.
      const unused = running.length ? folder !== null && !(await exists(folder)) : true;

      if (!own.data.has(composeProject) && unused) {
        stacks.push({
          composeProject,
          folder: running.length ? folder : null,
          containers: running.map(identity),
          networks: (networks.data.get(composeProject) ?? []).map(identity),
          volumes: input.volumes ? (volumes.data.get(composeProject) ?? []).map(identity) : [],
          images: ((images.data.get(composeProject) ?? []) as Inspection[]).flatMap(imageNames),
        });
      }
    }

    if (input.apply) {
      for (const stack of stacks) {
        const removed = await remove(stack);

        if (!removed.success) {
          return removed;
        }
      }

      // A seed snapshot that no remaining workspace uses goes with the volumes.
      if (input.volumes) {
        const released = await attempt(trace, () => releaseSeeds(docker, { projectId: project }));

        if (!released.success) {
          return released;
        }
      }
    }

    return succeed({ stacks });
  });
}
