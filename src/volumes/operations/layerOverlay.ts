import { operation, reject } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { CreateSeedVolume } from '@/volumes/operations/createSeedVolume.ts';
import { RunHelper } from '@/volumes/operations/runHelper.ts';
import { readBoth } from '@/volumes/lib/readBoth.ts';
import { listingScript } from '@/volumes/lib/scripts.ts';
import { baseLabel, roleLabel, upperLabel } from '@/volumes/operations/seed.ts';

type LayerInput = {
  docker: Docker;
  composeProject: string;
  key: string;
  target: string;
  base: string;
  image: string;
};

// The upper volume's two folders, its top one owned and moded like the base's top: overlay
// shows the upper's top folder, and Postgres refuses a data folder with the wrong owner.
export const upperScript =
  'mkdir -p /u/upper /u/work && chown "$(stat -c %u:%g /b)" /u/upper && ' +
  'chmod "$(stat -c %a /b)" /u/upper';

/** Builds and verifies an overlay.
 * @returns Nothing.
 * @error `volume_copy_mismatch`: overlay and base differ.
 * @error `volume_copy_failed`: a volume or helper failed.
 * @error `volume_copy_tool_missing`: a helper lacks a tool.
 * @error `docker_inspect_failed`: a mountpoint could not be read.
 */
export const LayerOverlay = operation({ name: 'Volumes.LayerOverlay', process });

// The workspace's volume as an overlay over the base, and checks it lists what the base does.
async function process(input: LayerInput): Promise<void> {
  const { docker, composeProject, key, target, base, image } = input;
  const upper = `${composeProject}_${key}_seedupper`;

  await CreateSeedVolume.execute({
    docker,
    name: upper,
    labels: {
      'com.docker.compose.project': composeProject,
      [roleLabel]: 'upper',
      [baseLabel]: base,
    },
  });

  try {
    await RunHelper.execute({
      docker,
      image,
      mounts: [
        { volume: base, destination: '/b', readOnly: true },
        { volume: upper, destination: '/u' },
      ],
      script: upperScript,
    });

    await CreateSeedVolume.execute({
      docker,
      name: target,
      overlay: { base, upper },
      labels: {
        'com.docker.compose.project': composeProject,
        'com.docker.compose.volume': key,
        [upperLabel]: upper,
      },
    });

    const [before, after] = await readBoth(
      () => listing(docker, image, base),
      () => listing(docker, image, target),
    );

    if (before.trim() !== after.trim()) {
      reject('volume_copy_mismatch');
    }
  } catch (error) {
    await RemoveVolumes.execute({ docker, names: [target, upper], bestEffort: true });

    throw error;
  }
}

function listing(docker: Docker, image: string, volume: string): Promise<string> {
  return RunHelper.execute({
    docker,
    image,
    mounts: [{ volume, destination: '/v', readOnly: true }],
    script: listingScript,
  });
}
