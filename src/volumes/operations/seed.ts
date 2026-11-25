import { operation, reject, Rejection, rejectTool, attempt } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { Manifest } from '@/projects/schemas.ts';
import {
  listingScript,
  readBoth,
  reflinkProbeScript,
  runHelper,
  sizeScript,
} from '@/volumes/helper.ts';
import { createCopy } from '@/volumes/operations/copy.ts';
import { imageFor } from '@/volumes/operations/plan.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

export type SeedStrategy = 'reflink' | 'overlay' | 'copy';

// An overlay seed is three volumes: the source's frozen snapshot (base), shared by every workspace
// seeded from it; the workspace's own changes (upper); and the overlay Compose mounts.
export const roleLabel = 'dev.ace.seed-role';

export const baseKeyLabel = 'dev.ace.seed-key';

export const baseLabel = 'dev.ace.seed-base';

export const upperLabel = 'dev.ace.seed-upper';

// The Compose project of the workspace a base snapshots, so cleanup keeps to its own project.
export const stackLabel = 'dev.ace.seed-stack';

type SeedInput = {
  // The workspace whose missing volumes are seeded.
  composeProject: string;
  workspaceName: string;
  manifest: Manifest;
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

type Holder = { id: string; running: boolean; task: boolean };

// The upper volume's two folders, its top one owned and moded like the base's top: overlay
// shows the upper's top folder, and Postgres refuses a data folder with the wrong owner.
const upperScript =
  'mkdir -p /u/upper /u/work && chown "$(stat -c %u:%g /b)" /u/upper && ' +
  'chmod "$(stat -c %a /b)" /u/upper';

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
 * @error Those of `Volumes.Copy`.
 */
export function createSeed({
  docker,
  restartDocker = docker,
  notice = () => {},
  trace,
}: {
  docker: Docker;
  // Starts the source's service again; built on a signal the caller never aborts.
  restartDocker?: Docker;
  notice?: (line: string) => void;
  trace: Trace;
}) {
  const Copy = createCopy({ docker, trace });

  return operation({
    name: 'Volumes.Seed',
    trace,
    validate,

    async process(input: SeedInput) {
      const seeded: SeededVolume[] = [];

      for (const [key, from] of seededKeys(input)) {
        const target = input.model.volumes[key].name ?? `${input.composeProject}_${key}`;

        if (!(await exists(target))) {
          seeded.push(await seedAfter(seeded, input, key, from));
        }
      }

      return seeded;
    },
  });

  // A refusal carries the volumes seeded before it.
  async function seedAfter(seeded: SeededVolume[], input: SeedInput, key: string, from: string) {
    try {
      return await seedVolume(input, key, from);
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      throw new Rejection(error.errors, { fields: { seeded }, details: error.details });
    }
  }

  async function seedVolume(input: SeedInput, key: string, from: string): Promise<SeededVolume> {
    const { composeProject, model, sources, confirmCopy } = input;
    const target = model.volumes[key].name ?? `${composeProject}_${key}`;
    const entry: SeededVolume = { key, target, from, source: null, strategy: null, paused: [] };
    const sourceProject = sources[from];

    if (!sourceProject) {
      notice(`Volume ${key} starts empty: there is no workspace ${from} to seed it from`);

      return entry;
    }

    const source = `${sourceProject}_${key}`;

    if (!(await exists(source))) {
      notice(`Volume ${key} starts empty: workspace ${from} has no such volume yet`);

      return entry;
    }

    entry.source = source;

    const image = imageFor(model, key);

    if (!image || !(await imageExists(image))) {
      return reject('volume_copy_image_missing');
    }

    const holding = await holders(source);

    // A task of the source writing to the volume cannot be paused the way a service can.
    if (holding.some((holder) => holder.task && holder.running)) {
      return reject('volume_in_use');
    }

    const running = holding.filter((holder) => holder.running).map((holder) => holder.id);
    const strategy = await pickStrategy(input, source, image);

    entry.strategy = strategy;

    if (strategy === 'overlay') {
      const base = `${sourceProject}_${key}_seedbase`;

      // A base made for an earlier workspace is reused: the source is not read again.
      if (!(await exists(base))) {
        notice(`Snapshotting volume ${key} of workspace ${from} for overlays (full copy, once)`);

        entry.paused = await copyPaused({
          running,
          confirmCopy,
          copy: () =>
            Copy.execute({
              composeProject: sourceProject,
              key,
              source,
              target: base,
              image,
              labels: { [roleLabel]: 'base', [baseKeyLabel]: key, [stackLabel]: sourceProject },
            }),
          source,
          image,
        });
      } else {
        notice(
          `Reusing the snapshot of volume ${key} of workspace ${from} made for an earlier workspace`,
        );
      }

      notice(`Seeding volume ${key} from workspace ${from} (overlay)`);

      await layerOverlay({ composeProject, key, target, base, image });

      return entry;
    }

    notice(`Seeding volume ${key} from workspace ${from} (${strategy})`);

    const paused = await copyPaused({
      running,
      confirmCopy,
      copy: () =>
        Copy.execute({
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

  async function exists(volume: string): Promise<boolean> {
    return (await docker.inspect('volume', volume)) !== null;
  }

  async function holders(volume: string): Promise<Holder[]> {
    const listed = await docker.command([
      'ps',
      '--all',
      '--filter',
      `volume=${volume}`,
      '--format',
      '{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.oneoff"}}',
    ]);

    if (!processSucceeded(listed)) {
      return rejectTool('docker', 'docker_inspect_failed', listed);
    }

    return listed.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [id, state, oneoff] = line.split('\t');

        return { id, running: state === 'running', task: oneoff === 'True' };
      });
  }

  async function imageExists(image: string): Promise<boolean> {
    return processSucceeded(
      await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]),
    );
  }

  // The cheapest strategy that works here, or the one --seed-strategy forces.
  async function pickStrategy(
    { composeProject, strategy: forced }: SeedInput,
    source: string,
    image: string,
  ): Promise<SeedStrategy> {
    if (forced === 'copy') {
      return 'copy';
    }

    if (forced !== 'overlay') {
      if (await probeReflink(composeProject, source, image)) {
        return 'reflink';
      }

      if (forced === 'reflink') {
        return reject('volume_reflink_unavailable');
      }
    }

    if (await probeOverlay(composeProject, image)) {
      return 'overlay';
    }

    return forced === 'overlay' ? reject('volume_overlay_unavailable') : 'copy';
  }

  // Whether a file of the source clones with a reflink, tried in a scratch volume of the workspace
  // that is removed again; a source without files has nothing to clone.
  async function probeReflink(
    composeProject: string,
    source: string,
    image: string,
  ): Promise<boolean> {
    const scratch = `${composeProject}_seedprobe`;

    await createVolume(scratch, ['--label', `com.docker.compose.project=${composeProject}`]);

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
      await attempt(null, () => docker.command(['volume', 'rm', scratch]));
    }
  }

  // Whether Docker here can mount an overlay volume (rootless or remote Docker may not): tried on
  // three scratch volumes of the workspace, removed again.
  async function probeOverlay(composeProject: string, image: string): Promise<boolean> {
    const lower = `${composeProject}_seedprobe_lower`;
    const upper = `${composeProject}_seedprobe_upper`;
    const merged = `${composeProject}_seedprobe`;
    const owned = ['--label', `com.docker.compose.project=${composeProject}`];

    try {
      for (const name of [lower, upper]) {
        await createVolume(name, owned);
      }
    } catch (error) {
      await removeVolumes([upper, lower]);

      throw error;
    }

    try {
      await runHelper(docker, {
        image,
        mounts: [`${lower}:/b:ro`, `${upper}:/u`],
        script: upperScript,
      });

      await createOverlay(merged, lower, upper, Object.fromEntries([owned[1].split('=')]));
      await runHelper(docker, { image, mounts: [`${merged}:/v`], script: 'true' });

      return true;
    } catch (error) {
      if (error instanceof Rejection) {
        return false;
      }

      throw error;
    } finally {
      await removeVolumes([merged, upper, lower]);
    }
  }

  // The workspace's volume as an overlay over the base, and checks it lists what the base does.
  async function layerOverlay({
    composeProject,
    key,
    target,
    base,
    image,
  }: {
    composeProject: string;
    key: string;
    target: string;
    base: string;
    image: string;
  }): Promise<void> {
    const upper = `${composeProject}_${key}_seedupper`;

    await createVolume(upper, [
      '--label',
      `com.docker.compose.project=${composeProject}`,
      '--label',
      `${roleLabel}=upper`,
      '--label',
      `${baseLabel}=${base}`,
    ]);

    const listing = (volume: string) =>
      runHelper(docker, { image, mounts: [`${volume}:/v:ro`], script: listingScript });

    try {
      await runHelper(docker, {
        image,
        mounts: [`${base}:/b:ro`, `${upper}:/u`],
        script: upperScript,
      });

      await createOverlay(target, base, upper, {
        'com.docker.compose.project': composeProject,
        'com.docker.compose.volume': key,
        [upperLabel]: upper,
      });

      const [before, after] = await readBoth(
        () => listing(base),
        () => listing(target),
      );

      if (before.trim() !== after.trim()) {
        reject('volume_copy_mismatch');
      }
    } catch (error) {
      await removeVolumes([target, upper]);

      throw error;
    }
  }

  // An overlay volume over `base`, writing into `upper`: Docker's local driver mounts it each time
  // a container uses the volume.
  async function createOverlay(
    target: string,
    base: string,
    upper: string,
    labels: Record<string, string>,
  ): Promise<void> {
    const lower = await mountpoint(base);
    const changes = await mountpoint(upper);

    await createVolume(target, [
      '--driver',
      'local',
      '--opt',
      'type=overlay',
      '--opt',
      'device=overlay',
      '--opt',
      `o=lowerdir=${lower},upperdir=${changes}/upper,workdir=${changes}/work`,
      ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
    ]);
  }

  async function mountpoint(volume: string): Promise<string> {
    const inspected = await docker.command([
      'volume',
      'inspect',
      '--format',
      '{{.Mountpoint}}',
      volume,
    ]);

    const path = inspected.stdout.trim();

    return processSucceeded(inspected) && path.startsWith('/')
      ? path
      : rejectTool('docker', 'docker_inspect_failed', inspected);
  }

  async function createVolume(name: string, options: string[]): Promise<void> {
    const created = await docker.command(['volume', 'create', ...options, name]);

    if (!processSucceeded(created)) {
      rejectTool('docker', 'volume_copy_failed', created);
    }
  }

  async function removeVolumes(names: string[]) {
    for (const name of names) {
      await attempt(null, () => docker.command(['volume', 'rm', name]));
    }
  }

  // Copies with the source's running service stopped, and starts it again whatever happens. A
  // full copy of a running source takes minutes, so it needs the user's yes first. Returns the
  // containers it stopped and started.
  async function copyPaused({
    running,
    confirmCopy,
    copy,
    source,
    image,
    full = true,
  }: {
    running: string[];
    confirmCopy: boolean;
    copy: () => Promise<unknown>;
    source: string;
    image: string;
    full?: boolean;
  }): Promise<string[]> {
    if (full) {
      if (running.length && !confirmCopy) {
        return reject('volume_seed_confirmation_required');
      }

      await roomForCopy(source, image);
    }

    let resumed = false;

    try {
      await pause(running);
      await copy();
    } finally {
      resumed = await resume(running);
    }

    return resumed ? running : reject('volume_seed_source_restart_failed');
  }

  // A full copy needs the source's size, with a tenth spare, free on Docker's disk.
  async function roomForCopy(source: string, image: string): Promise<void> {
    const sizes = await runHelper(docker, {
      image,
      mounts: [`${source}:/v:ro`],
      script: sizeScript,
    });

    const [usedKb, freeKb] = sizes.trim().split('\n').map(Number);

    if (!Number.isFinite(usedKb) || !Number.isFinite(freeKb)) {
      reject('volume_copy_failed');
    }

    if (usedKb * 1.1 > freeKb) {
      reject('disk_space_insufficient');
    }
  }

  async function pause(ids: string[]): Promise<void> {
    if (!ids.length) {
      return;
    }

    const stopped = await docker.command(['stop', ...ids]);

    if (!processSucceeded(stopped)) {
      rejectTool('docker', 'volume_seed_source_stop_failed', stopped);
    }
  }

  async function resume(ids: string[]): Promise<boolean> {
    if (!ids.length) {
      return true;
    }

    const started = await attempt(null, () => restartDocker.command(['start', ...ids]));

    return started.success && processSucceeded(started.data);
  }
}

function validate({ composeProject, workspaceName }: SeedInput) {
  if (!composeProject || !workspaceName) {
    reject('volume_seed_invalid');
  }
}

// The volumes `ace up` must seed: those with a `seed` naming another workspace, which this
// workspace does not have yet.
function seededKeys({ manifest, model, workspaceName }: SeedInput): [string, string][] {
  return Object.entries(manifest.resources.volumes).flatMap(([key, volume]) =>
    volume.seed &&
    volume.seed !== workspaceName &&
    model.volumes[key] &&
    !model.volumes[key].external
      ? [[key, volume.seed] as [string, string]]
      : [],
  );
}
