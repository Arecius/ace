import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import { RemoveVolumes } from '@/docker/operations/removeVolumes.ts';
import { CreateSeedVolume } from '@/volumes/operations/createSeedVolume.ts';
import { RunHelper } from '@/volumes/operations/runHelper.ts';
import { reflinkProbeScript } from '@/volumes/lib/scripts.ts';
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
  process,
});

// The cheapest strategy that works here, or the one --seed-strategy forces.
async function process(input: PickStrategyInput): Promise<SeedStrategy> {
  const { docker, composeProject, strategy: forced, source, image } = input;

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

  await CreateSeedVolume.execute({
    docker,
    name: scratch,
    labels: { 'com.docker.compose.project': composeProject },
  });

  try {
    const probed = await RunHelper.execute({
      docker,
      image,
      mounts: [
        { volume: source, destination: '/from', readOnly: true },
        { volume: scratch, destination: '/to' },
      ],
      script: reflinkProbeScript,
    });

    return probed.trim() === 'reflink';
  } catch (error) {
    if (error instanceof Rejection && error.errors[0].id === 'volume_reflink_unavailable') {
      return false;
    }

    throw error;
  } finally {
    await RemoveVolumes.execute({ docker, names: [scratch], bestEffort: true });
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
  const labels = { 'com.docker.compose.project': composeProject };

  try {
    for (const name of [lower, upper]) {
      await CreateSeedVolume.execute({ docker, name, labels });
    }
  } catch (error) {
    await RemoveVolumes.execute({ docker, names: [upper, lower], bestEffort: true });

    throw error;
  }

  try {
    await RunHelper.execute({
      docker,
      image,
      mounts: [
        { volume: lower, destination: '/b', readOnly: true },
        { volume: upper, destination: '/u' },
      ],
      script: upperScript,
    });

    await CreateSeedVolume.execute({
      docker,
      name: merged,
      overlay: { base: lower, upper },
      // The merged probe used the first value from the existing label assignment.
      labels: { 'com.docker.compose.project': composeProject.split('=')[0] },
    });

    await RunHelper.execute({
      docker,
      image,
      mounts: [{ volume: merged, destination: '/v' }],
      script: 'true',
    });

    return true;
  } catch (error) {
    if (error instanceof Rejection) {
      return false;
    }

    throw error;
  } finally {
    await RemoveVolumes.execute({ docker, names: [merged, upper, lower], bestEffort: true });
  }
}
