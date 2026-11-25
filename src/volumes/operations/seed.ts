import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import type { Manifest } from '@/projects/schemas.ts';
import { listingScript, reflinkProbeScript, runHelper, sizeScript } from '@/volumes/helper.ts';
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

function validate({ composeProject, workspaceName }: SeedInput): string[] {
  return composeProject && workspaceName ? [] : ['volume_seed_invalid'];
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

// Gives a workspace its own copy of another workspace's volumes, before its stack first starts:
// a reflink clone where the filesystem and the image allow it, else a full copy. The source's
// service is stopped while its volume is read, and started again.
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
  const { report } = trace;

  async function exists(volume: string): Promise<OperationResult<boolean>> {
    const inspected = await docker.inspect('volume', volume);

    return inspected.success ? succeed(inspected.data !== null) : inspected;
  }

  async function holders(volume: string): Promise<OperationResult<Holder[]>> {
    const listed = await docker.command([
      'ps',
      '--all',
      '--filter',
      `volume=${volume}`,
      '--format',
      '{{.ID}}\t{{.State}}\t{{.Label "com.docker.compose.oneoff"}}',
    ]);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return toolFailure('docker', 'docker_inspect_failed', listed.data);
    }

    return succeed(
      listed.data.stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [id, state, oneoff] = line.split('\t');

          return { id, running: state === 'running', task: oneoff === 'True' };
        }),
    );
  }

  async function imageExists(image: string): Promise<OperationResult<boolean>> {
    const inspected = await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]);

    return inspected.success ? succeed(processSucceeded(inspected.data)) : inspected;
  }

  // Whether a file of the source clones with a reflink, tried in a scratch volume of the workspace
  // that is removed again; a source without files has nothing to clone.
  async function probeReflink(
    composeProject: string,
    source: string,
    image: string,
  ): Promise<OperationResult<boolean>> {
    const scratch = `${composeProject}_seedprobe`;

    const created = await docker.command([
      'volume',
      'create',
      '--label',
      `com.docker.compose.project=${composeProject}`,
      scratch,
    ]);

    if (!created.success) {
      return created;
    }

    if (!processSucceeded(created.data)) {
      return toolFailure('docker', 'volume_copy_failed', created.data);
    }

    const probed = await runHelper(docker, {
      image,
      mounts: [`${source}:/from:ro`, `${scratch}:/to`],
      script: reflinkProbeScript,
    });

    await docker.command(['volume', 'rm', scratch]);

    if (!probed.success) {
      return probed.errors[0] === 'volume_reflink_unavailable' ? succeed(false) : probed;
    }

    return succeed(probed.data.trim() === 'reflink');
  }

  async function mountpoint(volume: string): Promise<OperationResult<string>> {
    const inspected = await docker.command([
      'volume',
      'inspect',
      '--format',
      '{{.Mountpoint}}',
      volume,
    ]);

    if (!inspected.success) {
      return inspected;
    }

    const path = inspected.data.stdout.trim();

    return processSucceeded(inspected.data) && path.startsWith('/')
      ? succeed(path)
      : toolFailure('docker', 'docker_inspect_failed', inspected.data);
  }

  async function createVolume(name: string, options: string[]): Promise<OperationResult<void>> {
    const created = await docker.command(['volume', 'create', ...options, name]);

    if (!created.success) {
      return created;
    }

    return processSucceeded(created.data)
      ? succeed(undefined)
      : toolFailure('docker', 'volume_copy_failed', created.data);
  }

  async function removeVolumes(names: string[]) {
    for (const name of names) {
      await docker.command(['volume', 'rm', name]);
    }
  }

  // The upper volume's two folders, its top one owned and moded like the base's top: overlay
  // shows the upper's top folder, and Postgres refuses a data folder with the wrong owner.
  const upperScript =
    'mkdir -p /u/upper /u/work && chown "$(stat -c %u:%g /b)" /u/upper && ' +
    'chmod "$(stat -c %a /b)" /u/upper';

  // An overlay volume over `base`, writing into `upper`: Docker's local driver mounts it each time
  // a container uses the volume.
  async function createOverlay(
    target: string,
    base: string,
    upper: string,
    labels: Record<string, string>,
  ): Promise<OperationResult<void>> {
    const lower = await mountpoint(base);

    if (!lower.success) {
      return lower;
    }

    const changes = await mountpoint(upper);

    if (!changes.success) {
      return changes;
    }

    return createVolume(target, [
      '--driver',
      'local',
      '--opt',
      'type=overlay',
      '--opt',
      'device=overlay',
      '--opt',
      `o=lowerdir=${lower.data},upperdir=${changes.data}/upper,workdir=${changes.data}/work`,
      ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
    ]);
  }

  // Whether Docker here can mount an overlay volume (rootless or remote Docker may not): tried on
  // three scratch volumes of the workspace, removed again.
  async function probeOverlay(
    composeProject: string,
    image: string,
  ): Promise<OperationResult<boolean>> {
    const lower = `${composeProject}_seedprobe_lower`;
    const upper = `${composeProject}_seedprobe_upper`;
    const merged = `${composeProject}_seedprobe`;
    const owned = ['--label', `com.docker.compose.project=${composeProject}`];

    for (const name of [lower, upper]) {
      const created = await createVolume(name, owned);

      if (!created.success) {
        await removeVolumes([upper, lower]);

        return created;
      }
    }

    const prepared = await runHelper(docker, {
      image,
      mounts: [`${lower}:/b:ro`, `${upper}:/u`],
      script: upperScript,
    });

    const layered = prepared.success
      ? await createOverlay(merged, lower, upper, Object.fromEntries([owned[1].split('=')]))
      : prepared;

    const mounted = layered.success
      ? await runHelper(docker, { image, mounts: [`${merged}:/v`], script: 'true' })
      : layered;

    await removeVolumes([merged, upper, lower]);

    return succeed(mounted.success);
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
  }): Promise<OperationResult<void>> {
    const upper = `${composeProject}_${key}_seedupper`;

    const created = await createVolume(upper, [
      '--label',
      `com.docker.compose.project=${composeProject}`,
      '--label',
      `${roleLabel}=upper`,
      '--label',
      `${baseLabel}=${base}`,
    ]);

    if (!created.success) {
      return created;
    }

    const prepared = await runHelper(docker, {
      image,
      mounts: [`${base}:/b:ro`, `${upper}:/u`],
      script: upperScript,
    });

    const layered = prepared.success
      ? await createOverlay(target, base, upper, {
          'com.docker.compose.project': composeProject,
          'com.docker.compose.volume': key,
          [upperLabel]: upper,
        })
      : prepared;

    if (!layered.success) {
      await removeVolumes([target, upper]);

      return layered;
    }

    const listing = (volume: string) =>
      runHelper(docker, { image, mounts: [`${volume}:/v:ro`], script: listingScript });

    const before = await listing(base);
    const after = await listing(target);

    if (before.success && after.success && before.data.trim() === after.data.trim()) {
      return succeed(undefined);
    }

    await removeVolumes([target, upper]);

    if (!before.success) {
      return before;
    }

    return after.success ? fail('volume_copy_mismatch') : after;
  }

  // A full copy needs the source's size, with a tenth spare, free on Docker's disk.
  async function roomForCopy(source: string, image: string): Promise<OperationResult<void>> {
    const sizes = await runHelper(docker, {
      image,
      mounts: [`${source}:/v:ro`],
      script: sizeScript,
    });

    if (!sizes.success) {
      return sizes;
    }

    const [usedKb, freeKb] = sizes.data.trim().split('\n').map(Number);

    if (!Number.isFinite(usedKb) || !Number.isFinite(freeKb)) {
      return fail('volume_copy_failed');
    }

    return usedKb * 1.1 > freeKb ? fail('disk_space_insufficient') : succeed(undefined);
  }

  async function pause(ids: string[]): Promise<OperationResult<void>> {
    if (!ids.length) {
      return succeed(undefined);
    }

    const stopped = await docker.command(['stop', ...ids]);

    if (!stopped.success) {
      return stopped;
    }

    return processSucceeded(stopped.data)
      ? succeed(undefined)
      : toolFailure('docker', 'volume_seed_source_stop_failed', stopped.data);
  }

  async function resume(ids: string[]): Promise<boolean> {
    if (!ids.length) {
      return true;
    }

    const started = await restartDocker.command(['start', ...ids]);

    return started.success && processSucceeded(started.data);
  }

  // The cheapest strategy that works here, or the one --seed-strategy forces.
  async function pickStrategy(
    { composeProject, strategy: forced }: SeedInput,
    source: string,
    image: string,
  ): Promise<OperationResult<SeedStrategy>> {
    if (forced === 'copy') {
      return succeed('copy');
    }

    if (forced !== 'overlay') {
      const reflink = await probeReflink(composeProject, source, image);

      if (!reflink.success) {
        return reflink;
      }

      if (reflink.data) {
        return succeed('reflink');
      }

      if (forced === 'reflink') {
        return fail('volume_reflink_unavailable');
      }
    }

    const overlay = await probeOverlay(composeProject, image);

    if (!overlay.success) {
      return overlay;
    }

    if (overlay.data) {
      return succeed('overlay');
    }

    return forced === 'overlay' ? fail('volume_overlay_unavailable') : succeed('copy');
  }

  // Copies with the source's running service stopped, and starts it again whatever happens. A
  // full copy of a running source takes minutes, so it needs the user's yes first.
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
    copy: () => Promise<OperationResult<unknown>>;
    source: string;
    image: string;
    full?: boolean;
  }): Promise<OperationResult<string[]>> {
    if (full) {
      if (running.length && !confirmCopy) {
        return fail('volume_seed_confirmation_required');
      }

      const room = await roomForCopy(source, image);

      if (!room.success) {
        return room;
      }
    }

    const paused = await pause(running);

    if (!paused.success) {
      await resume(running);

      return paused;
    }

    const copied = await copy();
    const resumed = await resume(running);

    if (!copied.success) {
      return copied;
    }

    return resumed ? succeed(running) : fail('volume_seed_source_restart_failed');
  }

  async function seedVolume(
    input: SeedInput,
    key: string,
    from: string,
  ): Promise<OperationResult<SeededVolume>> {
    const { composeProject, model, sources, confirmCopy } = input;
    const target = model.volumes[key].name ?? `${composeProject}_${key}`;
    const entry: SeededVolume = { key, target, from, source: null, strategy: null, paused: [] };
    const sourceProject = sources[from];

    if (!sourceProject) {
      notice(`Volume ${key} starts empty: there is no workspace ${from} to seed it from`);

      return succeed(entry);
    }

    const source = `${sourceProject}_${key}`;
    const present = await exists(source);

    if (!present.success) {
      return present;
    }

    if (!present.data) {
      notice(`Volume ${key} starts empty: workspace ${from} has no such volume yet`);

      return succeed(entry);
    }

    entry.source = source;

    const image = imageFor(model, key);
    const available = image ? await imageExists(image) : succeed(false);

    if (!available.success) {
      return available;
    }

    if (!image || !available.data) {
      return fail('volume_copy_image_missing');
    }

    const holding = await holders(source);

    if (!holding.success) {
      return holding;
    }

    // A task of the source writing to the volume cannot be paused the way a service can.
    if (holding.data.some((holder) => holder.task && holder.running)) {
      return fail('volume_in_use');
    }

    const running = holding.data.filter((holder) => holder.running).map((holder) => holder.id);
    const strategy = await pickStrategy(input, source, image);

    if (!strategy.success) {
      return strategy;
    }

    entry.strategy = strategy.data;

    if (strategy.data === 'overlay') {
      const base = `${sourceProject}_${key}_seedbase`;
      const made = await exists(base);

      if (!made.success) {
        return made;
      }

      // A base made for an earlier workspace is reused: the source is not read again.
      if (!made.data) {
        notice(`Snapshotting volume ${key} of workspace ${from} for overlays (full copy, once)`);

        const snapshot = await copyPaused({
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

        if (!snapshot.success) {
          return snapshot;
        }

        entry.paused = snapshot.data;
      } else {
        notice(
          `Reusing the snapshot of volume ${key} of workspace ${from} made for an earlier workspace`,
        );
      }

      notice(`Seeding volume ${key} from workspace ${from} (overlay)`);

      const layered = await layerOverlay({ composeProject, key, target, base, image });

      return layered.success ? succeed(entry) : layered;
    }

    notice(`Seeding volume ${key} from workspace ${from} (${strategy.data})`);

    const copied = await copyPaused({
      running,
      confirmCopy,
      copy: () =>
        Copy.execute({
          composeProject,
          key,
          source,
          target,
          image,
          reflink: strategy.data === 'reflink',
        }),
      source,
      image,
      full: strategy.data === 'copy',
    });

    return copied.success ? succeed({ ...entry, paused: copied.data }) : copied;
  }

  return operation<SeedInput, SeededVolume[]>('Volumes.Seed', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const seeded: SeededVolume[] = [];

    for (const [key, from] of seededKeys(input)) {
      const target = input.model.volumes[key].name ?? `${input.composeProject}_${key}`;
      const present = await exists(target);

      if (!present.success) {
        return present;
      }

      if (!present.data) {
        const volume = await seedVolume(input, key, from);

        if (!volume.success) {
          report.seeded = seeded;

          return volume;
        }

        seeded.push(volume.data);
      }
    }

    return succeed(seeded);
  });
}
