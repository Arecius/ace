import { operation, reject, Rejection } from '@/core/operation.ts';
import { SeedVolume } from '@/volumes/operations/seedVolume.ts';
import type { NoticeSink } from '@/core/notice.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { seededKeys } from '@/volumes/lib/seededKeys.ts';
import { type ComposeModel } from '@/docker/lib/composeModel.ts';

export type SeedStrategy = 'reflink' | 'overlay' | 'copy';

// An overlay seed is three volumes: the source's frozen snapshot (base), shared by every workspace
// seeded from it; the workspace's own changes (upper); and the overlay Compose mounts.
export const roleLabel = 'dev.ace.seed-role';

export const baseKeyLabel = 'dev.ace.seed-key';

export const baseLabel = 'dev.ace.seed-base';

export const upperLabel = 'dev.ace.seed-upper';

// The Compose project of the workspace a base snapshots, so cleanup keeps to its own project.
export const stackLabel = 'dev.ace.seed-stack';

// On a snapshot: the folder of the checkout that made it. Git keeps nothing that tells one clone
// from another, so a checkout that is moved or renamed no longer answers to it.
export const checkoutLabel = 'dev.ace.seed-checkout';

export type SeedInput = {
  docker: Docker;
  // Starts the source's service again; built on a signal the caller never aborts. The same Docker
  // when absent.
  restartDocker?: Docker;
  notice?: NoticeSink;
  // The workspace whose missing volumes are seeded.
  composeProject: string;
  workspaceName: string;
  manifest: Manifest;
  // The folder of the main checkout, which a snapshot made here is labelled with.
  checkout?: string;
  model: ComposeModel;
  // The Compose project of each workspace named by a `seed`; a workspace that does not exist is
  // absent, and its volumes start empty.
  sources: Record<string, string>;
  // Forces a strategy; otherwise a reflink where it works, else a full copy.
  strategy?: SeedStrategy;
  // A full copy of a volume whose service is running stops that service for minutes: only when
  // the user said yes.
  confirmCopy: boolean;
};

export type SeededVolume = {
  key: string;
  target: string;
  // The workspace the data comes from, and its volume (null when it has none).
  from: string;
  source: string | null;
  strategy: SeedStrategy | null;
  // Containers of the source stopped for the clone and started again.
  paused: string[];
};

type Tools = Required<Pick<SeedInput, 'docker' | 'restartDocker' | 'notice'>>;

/**
 * Volumes.Seed: gives a workspace its own copy of another workspace's volumes, before its stack
 * first starts: a reflink clone where the filesystem and the image allow it, else an overlay, else
 * a full copy. The source's service is stopped while its volume is read, and started again.
 *
 * @returns The volumes seeded, each with its source and strategy. A refusal while seeding one
 * carries those seeded before it in the field `seeded`.
 * @error `volume_seed_invalid`: the Compose project or the workspace name is missing.
 * @error `volume_copy_image_missing`: no service image mounts the volume, or it is not pulled.
 * @error `volume_in_use`: a running task of the source holds the volume.
 * @error `volume_reflink_unavailable`: a reflink was forced where it cannot work.
 * @error `volume_overlay_unavailable`: an overlay was forced where Docker cannot mount one.
 * @error `volume_seed_confirmation_required`: a full copy would stop a running service and the
 * user has not said yes.
 * @error `disk_space_insufficient`: a full copy does not fit on Docker's disk.
 * @error `volume_seed_source_stop_failed`: Docker refused to stop the source's containers.
 * @error `volume_seed_source_restart_failed`: the copy is made and the source did not start again.
 * @error `volume_copy_mismatch`: the overlay does not list what its base lists.
 * @error `volume_copy_failed`: Docker refused to create a volume, or a helper container failed.
 * @error `docker_inspect_failed`: Docker refused to list a volume's containers or its mountpoint.
 * @error `volume_copy_invalid`: the copy arguments are invalid.
 * @error `volume_copy_tool_missing`: a helper lacks a tool.
 */
export const Seed = operation({
  name: 'Volumes.Seed',
  validate,

  process,
});

function validate({ composeProject, workspaceName }: SeedInput) {
  if (!composeProject || !workspaceName) {
    reject('volume_seed_invalid');
  }
}

async function process(input: SeedInput) {
  const { docker, restartDocker = docker, notice = () => {} } = input;
  const seeded: SeededVolume[] = [];

  for (const [key, from] of seededKeys(input)) {
    const target = input.model.volumes[key].name ?? `${input.composeProject}_${key}`;

    if ((await InspectVolume.execute({ docker, name: target })) === null) {
      seeded.push(await seedAfter({ docker, restartDocker, notice }, seeded, input, key, from));
    }
  }

  return seeded;
}

// A refusal carries the volumes seeded before it.
async function seedAfter(
  { docker, restartDocker, notice }: Pick<Tools, 'docker' | 'restartDocker' | 'notice'>,
  seeded: SeededVolume[],
  input: SeedInput,
  key: string,
  from: string,
) {
  try {
    return await SeedVolume.execute({ ...input, docker, restartDocker, notice, key, from });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    throw new Rejection(error.errors, { fields: { seeded }, details: error.details });
  }
}
