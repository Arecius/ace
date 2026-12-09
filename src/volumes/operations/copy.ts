import { operation, reject } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { InspectVolume } from '@/docker/operations/inspectVolume.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { CreateSeedVolume } from '@/volumes/operations/createSeedVolume.ts';
import { RunHelper } from '@/volumes/operations/runHelper.ts';
import { readBoth } from '@/volumes/lib/readBoth.ts';
import { copyDeadlineMs, copyScript, listingScript, reflinkScript } from '@/volumes/lib/scripts.ts';

type CopyInput = {
  docker: Docker;
  composeProject: string;
  key: string;
  source: string;
  target: string;
  image: string;
  // Clone with reflinks instead of copying the bytes; only where a probe showed it works.
  reflink?: boolean;
  // Labels of the new volume; Compose's for the workspace's volume by default.
  labels?: Record<string, string>;
};

/**
 * Volumes.Copy: copies one volume into a new, empty one Compose will adopt as the workspace's,
 * then checks that both list the same entries; a copy that differs is deleted, and the source is
 * never touched.
 *
 * @returns The target volume and the hash of its listing.
 * @error `volume_copy_invalid`: source, target or image is missing, or source and target are one.
 * @error `volume_copy_failed`: Docker refused to create the volume, or the copy or a listing failed.
 * @error `volume_copy_tool_missing`: the image lacks a tool the copy needs.
 * @error `volume_reflink_unavailable`: a reflink clone was asked for where it cannot work.
 * @error `volume_copy_mismatch`: the copy does not list what the source lists, or the source lists
 * nothing.
 */
export const Copy = operation({
  name: 'Volumes.Copy',
  validate,

  process,
});

function validate({ source, target, image }: CopyInput) {
  if (!source || !target || !image || source === target) {
    reject('volume_copy_invalid');
  }
}

async function process(input: CopyInput) {
  const {
    docker,
    composeProject,
    key,
    source,
    target,
    image,
    reflink = false,
    labels = {
      'com.docker.compose.project': composeProject,
      'com.docker.compose.volume': key,
    },
  } = input;

  // An empty volume of that name may exist (the plan refused a non-empty one): it is replaced
  // so the new one carries Compose's labels.
  const existing = await InspectVolume.execute({ docker, name: target });

  if (existing) {
    await removeTarget({ docker }, target);
  }

  await CreateSeedVolume.execute({ docker, name: target, labels });

  try {
    await RunHelper.execute({
      docker,
      image,
      mounts: [
        { volume: source, destination: '/from', readOnly: true },
        { volume: target, destination: '/to' },
      ],
      script: reflink ? reflinkScript : copyScript,
      deadlineMs: copyDeadlineMs,
    });

    const [before, after] = await readBoth(
      () => listing({ docker }, source, image),
      () => listing({ docker }, target, image),
    );

    if (!before.trim() || before.trim() !== after.trim()) {
      return reject('volume_copy_mismatch');
    }

    return { target, listing: after.trim() };
  } catch (error) {
    await removeTarget({ docker }, target);

    throw error;
  }
}

async function removeTarget({ docker }: Pick<CopyInput, 'docker'>, target: string) {
  await RemoveVolumes.execute({ docker, names: [target], bestEffort: true });
}

function listing({ docker }: Pick<CopyInput, 'docker'>, volume: string, image: string) {
  return RunHelper.execute({
    docker,
    image,
    mounts: [{ volume, destination: '/v', readOnly: true }],
    script: listingScript,
    deadlineMs: copyDeadlineMs,
  });
}
