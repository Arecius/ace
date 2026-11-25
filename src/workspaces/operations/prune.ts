import { join } from '@std/path';
import { operation, Rejection, rejectTool, rejectWith } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker, DockerInspection, Inspection } from '@/infrastructure/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { composeProjectName, hasComposeNameShape } from '@/projects/compose-name.ts';
import { listNamedWorkspaces, workspacesRoot } from '@/projects/marker.ts';
import { createRelease } from '@/volumes/operations/release.ts';
import { createSelect } from '@/projects/operations/select.ts';

type PruneInput = {
  directory: string;
  // Also delete volumes, as `docker system prune --volumes` does.
  volumes: boolean;
  // Also delete the stacks' built images, as `docker system prune -a` deletes unused ones.
  images: boolean;
  // False lists what would go and removes nothing.
  apply: boolean;
  // The user saw the listing and said yes; removing anything needs it.
  confirmed: boolean;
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

/**
 * Workspaces.Prune: removes what no workspace of this project uses any more, wherever its checkout
 * was:
 *   - a stack with containers whose folder (Compose's working-directory label) is gone;
 *   - the networks of a stack that has no container left and is not a workspace of this checkout,
 *     and with `volumes` its volumes too; with `images` both kinds also lose their built images.
 *     Nothing records where such a stack ran, so a checkout elsewhere that is only `down` looks
 *     the same: the listing is shown before anything goes.
 * Stacks are told apart by Compose's project label, and only names of this project's shape count.
 * A refusal of the project selection or of Docker's listings passes through.
 *
 * @returns The stacks that go, or with `apply` the ones that went.
 * @error `confirmation_required`: there are stacks to remove and `confirmed` was not given; the
 *   field `prune` lists them.
 * @error `docker_remove_failed`: Docker refused to remove an object of a stack.
 */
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
  const Release = createRelease({ docker, trace });

  return operation({
    name: 'Workspaces.Prune',
    trace,
    validate,

    async process({ volumes, apply }: PruneInput, { project, stacks }) {
      if (apply) {
        for (const stack of stacks) {
          await remove(stack);
        }

        // A seed snapshot that no remaining workspace uses goes with the volumes.
        if (volumes) {
          await Release.execute({ projectId: project });
        }
      }

      return { stacks };
    },
  });

  async function validate({ directory, volumes, images, apply, confirmed }: PruneInput) {
    const { manifest, projectRoot } = await Select.execute({ directory });
    const project = manifest.project.id;
    const own = await ownStacks({ manifest, projectRoot });
    const stacks = await unusedStacks({ project, own, volumes, images });

    if (apply && stacks.length && !confirmed) {
      return rejectWith('confirmation_required', { prune: stacks });
    }

    return { project, stacks };
  }

  // This checkout's default workspace and its named ones: never pruned.
  async function ownStacks({
    manifest,
    projectRoot,
  }: Pick<Awaited<ReturnType<typeof Select.execute>>, 'manifest' | 'projectRoot'>): Promise<
    Set<string>
  > {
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

    return own;
  }

  // The stacks of this project's shape that nothing uses, with what each one holds.
  async function unusedStacks({
    project,
    own,
    volumes: withVolumes,
    images: withImages,
  }: Pick<PruneInput, 'volumes' | 'images'> & {
    project: string;
    own: Set<string>;
  }): Promise<PrunedStack[]> {
    const containers = await byStack('container', project);
    const networks = await byStack('network', project);
    const volumes = await byStack('volume', project);

    const images = withImages ? await byStack('image', project) : new Map<string, Inspection[]>();

    const names = new Set([
      ...containers.keys(),
      ...networks.keys(),
      ...(withVolumes ? volumes.keys() : []),
      ...images.keys(),
    ]);

    const stacks: PrunedStack[] = [];

    for (const composeProject of [...names].sort()) {
      const running = containers.get(composeProject) ?? [];
      const [first] = running;
      const folder = first?.Config?.Labels?.[directoryLabel] ?? null;

      // A stack with containers stays while its folder is there. One without containers is only
      // networks, or volumes when they were asked for: what is left of a stack.
      const unused = running.length ? folder !== null && !(await exists(folder)) : true;

      if (!own.has(composeProject) && unused) {
        stacks.push({
          composeProject,
          folder: running.length ? folder : null,
          containers: running.map(identity),
          networks: (networks.get(composeProject) ?? []).map(identity),
          volumes: withVolumes ? (volumes.get(composeProject) ?? []).map(identity) : [],
          images: (images.get(composeProject) ?? []).flatMap(imageNames),
        });
      }
    }

    return stacks;
  }

  // Every object of this project's shape, grouped by stack.
  async function byStack(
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

  async function remove(stack: PrunedStack): Promise<void> {
    const steps: [string[], string[]][] = [
      [['rm', '--force'], stack.containers],
      [['network', 'rm'], stack.networks],
      [['volume', 'rm'], stack.volumes],
      [['image', 'rm'], stack.images],
    ];

    for (const [argv, ids] of steps) {
      await removeAll(argv, ids);
    }
  }

  async function removeAll(argv: string[], ids: string[]): Promise<void> {
    for (const id of ids) {
      const removed = await docker.command([...argv, id]);

      if (!processSucceeded(removed)) {
        rejectTool('docker', 'docker_remove_failed', removed);
      }
    }
  }
}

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
