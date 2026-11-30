import { operation, reject, Rejection } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { reflinkProbeScript, runHelper } from '@/volumes/helper.ts';
import { createOverlay, createVolume, removeVolumes } from '@/volumes/operations/overlaySupport.ts';
import { upperScript } from '@/volumes/operations/layerOverlay.ts';
import type { SeedStrategy } from '@/volumes/operations/seed.ts';

type PickStrategyInput = {
  docker: Docker;
  composeProject: string;
  strategy?: SeedStrategy;
  source: string;
  image: string;
};

/** Selects a supported strategy.
 * @returns The chosen strategy.
 * @error `volume_reflink_unavailable`: the forced reflink is unavailable.
 * @error `volume_overlay_unavailable`: the forced overlay is unavailable.
 * @error `volume_copy_failed`: a probe could not create a volume.
 * @error `volume_copy_tool_missing`: a probe lacks a required tool.
 */
export const PickSeedStrategy = operation({
  name: 'Volumes.PickSeedStrategy',
  process: pickStrategy,
});

// The cheapest strategy that works here, or the one --seed-strategy forces.
async function pickStrategy({
  docker,
  composeProject,
  strategy: forced,
  source,
  image,
}: PickStrategyInput): Promise<SeedStrategy> {
  if (forced === 'copy') {
    return 'copy';
  }

  if (forced !== 'overlay') {
    if (await probeReflink({ docker }, composeProject, source, image)) {
      return 'reflink';
    }

    if (forced === 'reflink') {
      return reject('volume_reflink_unavailable');
    }
  }

  if (await probeOverlay({ docker }, composeProject, image)) {
    return 'overlay';
  }

  return forced === 'overlay' ? reject('volume_overlay_unavailable') : 'copy';
}

// Whether a file of the source clones with a reflink, tried in a scratch volume of the workspace
// that is removed again; a source without files has nothing to clone.
async function probeReflink(
  { docker }: { docker: Docker },
  composeProject: string,
  source: string,
  image: string,
): Promise<boolean> {
  const scratch = `${composeProject}_seedprobe`;

  await createVolume({ docker }, scratch, [
    '--label',
    `com.docker.compose.project=${composeProject}`,
  ]);

  try {
    const probed = await runHelper(docker, {
      image,
      mounts: [`${source}:/from:ro`, `${scratch}:/to`],
      script: reflinkProbeScript,
    });

    return probed.trim() === 'reflink';
  } catch (error) {
    if (error instanceof Rejection && error.errors[0].id === 'volume_reflink_unavailable') {
      return false;
    }

    throw error;
  } finally {
    await tryCommand(docker, ['volume', 'rm', scratch]);
  }
}

// Whether Docker here can mount an overlay volume (rootless or remote Docker may not): tried on
// three scratch volumes of the workspace, removed again.
async function probeOverlay(
  { docker }: { docker: Docker },
  composeProject: string,
  image: string,
): Promise<boolean> {
  const lower = `${composeProject}_seedprobe_lower`;
  const upper = `${composeProject}_seedprobe_upper`;
  const merged = `${composeProject}_seedprobe`;
  const owned = ['--label', `com.docker.compose.project=${composeProject}`];

  try {
    for (const name of [lower, upper]) {
      await createVolume({ docker }, name, owned);
    }
  } catch (error) {
    await removeVolumes({ docker }, [upper, lower]);

    throw error;
  }

  try {
    await runHelper(docker, {
      image,
      mounts: [`${lower}:/b:ro`, `${upper}:/u`],
      script: upperScript,
    });

    await createOverlay(
      { docker },
      merged,
      lower,
      upper,
      Object.fromEntries([owned[1].split('=')]),
    );

    await runHelper(docker, { image, mounts: [`${merged}:/v`], script: 'true' });

    return true;
  } catch (error) {
    if (error instanceof Rejection) {
      return false;
    }

    throw error;
  } finally {
    await removeVolumes({ docker }, [merged, upper, lower]);
  }
}
