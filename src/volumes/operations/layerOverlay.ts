import { operation, reject } from '@/core/operation.ts';
import {
  createOverlayVolume,
  createVolume,
  type Docker,
  removeVolumes,
  runHelperContainer,
} from '@/infrastructure/docker.ts';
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

  await createVolume(docker, upper, [
    '--label',
    `com.docker.compose.project=${composeProject}`,
    '--label',
    `${roleLabel}=upper`,
    '--label',
    `${baseLabel}=${base}`,
  ]);

  try {
    await runHelperContainer(docker, {
      image,
      mounts: [`${base}:/b:ro`, `${upper}:/u`],
      script: upperScript,
    });

    await createOverlayVolume(docker, target, base, upper, {
      'com.docker.compose.project': composeProject,
      'com.docker.compose.volume': key,
      [upperLabel]: upper,
    });

    const [before, after] = await readBoth(
      () => listing(docker, image, base),
      () => listing(docker, image, target),
    );

    if (before.trim() !== after.trim()) {
      reject('volume_copy_mismatch');
    }
  } catch (error) {
    await removeVolumes(docker, [target, upper]);

    throw error;
  }
}

function listing(docker: Docker, image: string, volume: string): Promise<string> {
  return runHelperContainer(docker, { image, mounts: [`${volume}:/v:ro`], script: listingScript });
}
