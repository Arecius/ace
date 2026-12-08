import { recordChange } from '@/core/changes.ts';
import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { CopyPaused } from '@/volumes/operations/copyPaused.ts';
import { LayerOverlay } from '@/volumes/operations/layerOverlay.ts';
import { PickSeedStrategy } from '@/volumes/operations/pickSeedStrategy.ts';
import { Copy } from '@/volumes/operations/copy.ts';
import { imageFor } from '@/volumes/operations/plan.ts';
import {
  baseKeyLabel,
  checkoutLabel,
  roleLabel,
  type SeededVolume,
  type SeedInput,
  stackLabel,
} from '@/volumes/operations/seed.ts';

type SeedVolumeInput = SeedInput & {
  restartDocker: Docker;
  notice: NonNullable<SeedInput['notice']>;
  key: string;
  from: string;
};
type Holder = { id: string; running: boolean; task: boolean; service: string };

/** Seeds one volume from its source.
 * @returns The seeded volume.
 * @error `volume_copy_image_missing`: no image is available.
 * @error `volume_in_use`: a running task holds the source.
 * @error `docker_inspect_failed`: Docker could not list holders or mountpoints.
 * @error `volume_reflink_unavailable`: reflink was forced but unavailable.
 * @error `volume_overlay_unavailable`: overlay was forced but unavailable.
 * @error `volume_seed_confirmation_required`: a full copy needs confirmation.
 * @error `disk_space_insufficient`: the copy will not fit.
 * @error `volume_seed_source_stop_failed`: the source did not stop.
 * @error `volume_seed_source_restart_failed`: the source did not restart.
 * @error `volume_copy_invalid`: the copy arguments are invalid.
 * @error `volume_copy_failed`: Docker or a helper failed.
 * @error `volume_copy_tool_missing`: a helper lacks a tool.
 * @error `volume_copy_mismatch`: the copied listings differ.
 */
export const SeedVolume = operation({ name: 'Volumes.SeedVolume', validate, process });

async function validate(input: SeedVolumeInput) {
  const { docker, notice, key, from } = input;
  const { composeProject, model, sources } = input;
  const target = model.volumes[key].name ?? `${composeProject}_${key}`;
  const entry: SeededVolume = { key, target, from, source: null, strategy: null, paused: [] };
  const sourceProject = sources[from];

  if (!sourceProject) {
    notice({ id: 'volume_starts_empty', reason: 'no_workspace', key, from });

    return { entry, sourceProject: null, source: null, image: null, running: [], services: [] };
  }

  const source = `${sourceProject}_${key}`;

  if (!(await exists({ docker }, source))) {
    notice({ id: 'volume_starts_empty', reason: 'no_volume', key, from });

    return { entry, sourceProject: null, source: null, image: null, running: [], services: [] };
  }

  entry.source = source;

  const image = imageFor(model, key);

  if (!image || !(await imageExists({ docker }, image))) {
    return reject('volume_copy_image_missing');
  }

  const holding = await holders({ docker }, source);

  // A task of the source writing to the volume cannot be paused the way a service can.
  if (holding.some((holder) => holder.task && holder.running)) {
    return reject('volume_in_use');
  }

  const stopping = holding.filter((holder) => holder.running);
  const running = stopping.map((holder) => holder.id);
  const services = [...new Set(stopping.map((holder) => holder.service))];

  return { entry, sourceProject, source, image, running, services };
}

async function process(
  input: SeedVolumeInput,
  inputData: Awaited<ReturnType<typeof validate>>,
): Promise<SeededVolume> {
  const { entry: validatedEntry, sourceProject, source, image, running, services } = inputData;

  const entry = { ...validatedEntry };

  if (!sourceProject || !source || !image) {
    return entry;
  }

  const { docker, restartDocker, notice, key, from, composeProject, confirmCopy } = input;
  const { target } = entry;
  // What the copy says when it stops the source's services and starts them again.
  const stops = { notice, workspace: from, volume: key, services };

  const strategy = await PickSeedStrategy.execute({
    docker,
    composeProject,
    strategy: input.strategy,
    source,
    image,
  });

  entry.strategy = strategy;

  if (strategy === 'overlay') {
    const base = `${sourceProject}_${key}_seedbase`;

    // A base made for an earlier workspace is reused: the source is not read again.
    if (!(await exists({ docker }, base))) {
      notice({ id: 'volume_snapshot_started', key, from });

      entry.paused = await CopyPaused.execute({
        ...stops,
        docker,
        restartDocker,
        running,
        confirmCopy,
        copy: () =>
          Copy.execute({
            docker,
            composeProject: sourceProject,
            key,
            source,
            target: base,
            image,
            labels: {
              [roleLabel]: 'base',
              [baseKeyLabel]: key,
              [stackLabel]: sourceProject,
              ...(input.checkout ? { [checkoutLabel]: input.checkout } : {}),
            },
          }),
        source,
        image,
      });

      recordChange('snapshotsCreated', { workspace: from, volume: key, snapshot: base });
    } else {
      notice({ id: 'volume_snapshot_reused', key, from });
    }

    notice({ id: 'volume_seeding', key, from, strategy: 'overlay' });

    await LayerOverlay.execute({ docker, composeProject, key, target, base, image });

    return entry;
  }

  notice({ id: 'volume_seeding', key, from, strategy });

  const paused = await CopyPaused.execute({
    ...stops,
    docker,
    restartDocker,
    running,
    confirmCopy,
    copy: () =>
      Copy.execute({
        docker,
        composeProject,
        key,
        source,
        target,
        image,
        reflink: strategy === 'reflink',
      }),
    source,
    image,
    full: strategy === 'copy',
  });

  return { ...entry, paused };
}

async function exists({ docker }: { docker: Docker }, volume: string): Promise<boolean> {
  return (await docker.inspect('volume', volume)) !== null;
}

async function holders({ docker }: { docker: Docker }, volume: string): Promise<Holder[]> {
  const listed = await docker.command([
    'ps',
    '--all',
    '--filter',
    `volume=${volume}`,
    '--format',
    '{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.oneoff"}}\t{{.Label "com.docker.compose.service"}}',
  ]);

  if (!processSucceeded(listed)) {
    return rejectTool('docker', 'docker_inspect_failed', listed);
  }

  return listed.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id, state, oneoff, service] = line.split('\t');

      // A container Compose did not make has no service name to say: its id is the name then.
      return { id, running: state === 'running', task: oneoff === 'True', service: service || id };
    });
}

async function imageExists({ docker }: { docker: Docker }, image: string): Promise<boolean> {
  return processSucceeded(await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]));
}
