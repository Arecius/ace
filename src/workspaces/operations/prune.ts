import { operation, Rejection, rejectWith } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/docker/docker.ts';
import { canonical } from '@/infrastructure/paths.ts';
import { FetchComposeName } from '@/projects/operations/fetchComposeName.ts';
import { workspacesRoot } from '@/workspaces/queries/workspacesRoot.ts';
import { ListHeldFolders } from '@/workspaces/operations/listHeldFolders.ts';
import { workspaceFolder } from '@/workspaces/queries/workspaceFolder.ts';
import { checkoutOf } from '@/workspaces/queries/checkoutOf.ts';
import { otherCheckouts } from '@/workspaces/queries/otherCheckouts.ts';
import { type OwnSnapshots, Release } from '@/volumes/operations/release.ts';
import {
  ListUnusedSnapshots,
  type UnknownSnapshot,
} from '@/volumes/operations/listUnusedSnapshots.ts';
import { FetchSnapshotOwners } from '@/workspaces/operations/fetchSnapshotOwners.ts';
import { Select } from '@/workspaces/operations/select.ts';
import { onlyShown } from '@/workspaces/lib/onlyShown.ts';
import { unusedStacks } from '@/workspaces/queries/unusedStacks.ts';
import { RemoveDockerObjects } from '@/workspaces/operations/removeDockerObjects.ts';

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
  // With `apply`: the output of this operation's own listing, taken moments ago and shown to the
  // user. It is applied as it is, with no second look at Docker; `shown` is not needed with it.
  listed?: PruneOutput;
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
  // Seed snapshots of this checkout that nothing will use; with `apply`, those deleted. Absent when
  // none, and without `volumes`.
  snapshots?: string[];
  // Unused seed snapshots whose checkout is gone: listed with `volumes`, never deleted. Absent when
  // none.
  unknownSnapshots?: UnknownSnapshot[];
};

// What the operation gives: the listing, and the seed volumes Docker refused to delete.
type PruneResult = PruneOutput & { volumesNotRemoved?: string[] };

// What the validation settled: the stacks to list or remove and what was left out of them.
type Planned = {
  project: string;
  stacks: PrunedStack[];
  skipped: string[];
  onlyVolumes: OnlyVolumes[];
  snapshots: string[];
  unknownSnapshots: UnknownSnapshot[];
  own: OwnSnapshots;
};

/**
 * Workspaces.Prune: lists, and with `confirmed` removes, everything of this project that no folder
 * still holding a workspace owns, as `docker system prune` does: the safeguard is the listing and
 * the yes. Two kinds, kept apart (`stackOwner` tells them):
 *   - `leftover`: a stack with containers that ran from a folder under this checkout's workspaces
 *     root that holds no workspace any more (no `.git` and no marker).
 *   - `unknown`: a stack with no container (volumes, networks, with `images` built images): nothing
 *     on it says which checkout made it, so it may be another clone's.
 * Each goes with its networks, with `volumes` its volumes and with `images` its built images; an
 * unknown stack with nothing but volumes, and no `volumes`, is not listed and is named in
 * `onlyVolumes`. With `volumes` the seed snapshots of this checkout that nothing will use go too and
 * are listed in `snapshots`; those of a checkout that is gone are listed in `unknownSnapshots` and
 * left. A stack with containers that ran anywhere else, and every stack of a folder that
 * holds a workspace, of this checkout or another, is never taken. Stacks are told apart by Compose's project label, and only names
 * of this project's shape count. A refusal of the project selection or of Docker's listings passes
 * through.
 *
 * @returns The stacks that go, or with `apply` the ones that went.
 * @error `confirmation_required`: there is something to remove and `confirmed` was not given; the
 *   field `prune` lists the stacks, `pruneSnapshots` the snapshots and `unknownSnapshots` those that
 *   would be left.
 * @error `docker_remove_failed`: Docker refused to remove an object of a stack.
 */
export const Prune = operation({
  name: 'Workspaces.Prune',
  validate,
  process,
});

async function validate(input: PruneInput): Promise<Planned> {
  const { inspection, directory, volumes, images } = input;
  const { apply, confirmed, shown, listed } = input;
  const selected = await Select.execute({ directory });
  const { manifest, projectRoot } = selected;
  const project = manifest.project.id;

  const ownership: OwnSnapshots = (found) =>
    FetchSnapshotOwners.execute({ manifest, projectRoot, snapshots: found });

  if (apply && listed) {
    const { stacks, snapshots = [], unknownSnapshots = [], onlyVolumes = [] } = listed;

    refuseUnconfirmed(confirmed, { stacks, snapshots, unknownSnapshots });

    const kept = { snapshots, unknownSnapshots, own: ownership };

    return { project, stacks, skipped: [], onlyVolumes, ...kept };
  }

  const own = await ownStacks(selected);

  const { unused, onlyVolumes } = await unusedStacks({
    inspection,
    project,
    own: own.stacks,
    heldFolders: own.heldFolders,
    workspacesRoot: await workspacesRoot(manifest, projectRoot),
    others: await otherCheckouts({ manifest, projectRoot }),
    volumes,
    images,
  });

  const { stacks, skipped } =
    apply && shown ? onlyShown(shown, unused) : { stacks: unused, skipped: [] };

  const { own: snapshots, unknown: unknownSnapshots } = volumes
    ? await ListUnusedSnapshots.execute({
        docker: input.docker,
        projectId: project,
        own: ownership,
        going: stacks.flatMap((stack) => stack.volumes),
      })
    : { own: [], unknown: [] };

  if (apply) {
    refuseUnconfirmed(confirmed, { stacks, snapshots, unknownSnapshots });
  }

  const kept = { snapshots, unknownSnapshots, own: ownership };

  return { project, stacks, skipped, onlyVolumes, ...kept };
}

// Whether a listing has anything to remove: a stack or a seed snapshot.
export function prunesAnything({
  stacks,
  snapshots = [],
}: Pick<PruneOutput, 'stacks' | 'snapshots'>): boolean {
  return stacks.length > 0 || snapshots.length > 0;
}

function refuseUnconfirmed(
  confirmed: boolean,
  {
    stacks,
    snapshots,
    unknownSnapshots,
  }: Pick<Planned, 'stacks' | 'snapshots' | 'unknownSnapshots'>,
): void {
  if (prunesAnything({ stacks, snapshots }) && !confirmed) {
    rejectWith('confirmation_required', {
      prune: stacks,
      ...(snapshots.length ? { pruneSnapshots: snapshots } : {}),
      ...(unknownSnapshots.length ? { unknownSnapshots } : {}),
    });
  }
}

async function process(input: PruneInput, planned: Planned): Promise<PruneResult> {
  const { docker, volumes, apply } = input;
  const { project, stacks, skipped, onlyVolumes, snapshots, unknownSnapshots, own } = planned;

  const notes = {
    ...(skipped.length ? { skipped } : {}),
    ...(onlyVolumes.length ? { onlyVolumes } : {}),
    ...(unknownSnapshots.length ? { unknownSnapshots } : {}),
  };

  const found = snapshots.length ? { snapshots } : {};

  if (!apply || (!stacks.length && !snapshots.length)) {
    return { stacks, ...notes, ...found };
  }

  for (const stack of stacks) {
    await RemoveDockerObjects.execute({ docker, ...stack });
  }

  // The snapshots listed go with the volumes, once nothing uses them.
  if (!volumes || !snapshots.length) {
    return { stacks, ...notes };
  }

  const released = await Release.execute({ docker, projectId: project, own, only: snapshots });

  return {
    stacks,
    ...notes,
    ...(released.removed.length ? { snapshots: released.removed } : {}),
    ...(released.notRemoved.length ? { volumesNotRemoved: released.notRemoved } : {}),
  };
}

type OwnStacksInput = Pick<Awaited<ReturnType<typeof Select.execute>>, 'manifest' | 'projectRoot'>;

// The stacks never pruned: this checkout's default workspace and every folder under its workspaces
// root that still holds a workspace.
async function ownStacks(input: Awaited<ReturnType<typeof Select.execute>>): Promise<{
  stacks: Set<string>;
  heldFolders: Set<string>;
}> {
  const { manifest, projectRoot } = input;
  const held = await ListHeldFolders.execute({ manifest, projectRoot });
  const own = new Set<string>();

  for (const [workspace, path] of await workspaceFolders(input, held)) {
    try {
      const folder = await canonical(path);

      const composeProject =
        workspace === input.workspaceName && folder === input.workspaceRoot
          ? input.composeProject
          : await FetchComposeName.execute({ project: manifest.project.id, workspace, folder });

      own.add(composeProject);
    } catch (error) {
      // A workspace whose name gives no stack name has no stack to protect.
      if (!(error instanceof Rejection)) {
        throw error;
      }
    }
  }

  return { stacks: own, heldFolders: new Set(held) };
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
