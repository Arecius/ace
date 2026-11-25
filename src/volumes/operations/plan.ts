import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import {
  copyDeadlineMs,
  firstEntryScript,
  listingScript,
  runHelper,
  sizeScript,
} from '@/volumes/helper.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';

export type PlanInput = {
  // The workspace's Compose project, whose volumes receive the data.
  composeProject: string;
  // The Compose project the data comes from: a stack that ran before Ace.
  from: string;
  model: ComposeModel;
  // Source volume key -> target volume key, for keys renamed since.
  map: Record<string, string>;
  // Whether each source is deleted after its copy, so disk use only needs the largest volume.
  move: boolean;
};

export type VolumePlan = {
  key: string;
  target: string;
  source: string | null;
  // The image of the service that mounts the volume; the copy runs in it.
  image: string | null;
  usedKb: number | null;
  // The target already holds a copy that checks out against the source: an earlier import made it.
  imported: boolean;
  // Why this volume cannot be copied, as an error identifier; null when it can.
  problem: string | null;
};

export type ImportPlan = {
  volumes: VolumePlan[];
  // Source volumes no target key takes.
  unmatched: string[];
  freeKb: number | null;
  neededKb: number;
  problems: string[];
};

const projectLabel = 'com.docker.compose.project';
const volumeLabel = 'com.docker.compose.volume';
const namePattern = /^[a-z0-9][a-z0-9_.-]*$/;

function validate({ composeProject, from, map, model }: PlanInput): string[] {
  const errors: string[] = [];

  if (!namePattern.test(from)) {
    errors.push('volume_source_invalid');
  }

  if (from === composeProject) {
    errors.push('volume_source_invalid');
  }

  const targets = Object.keys(model.volumes);

  if (Object.values(map).some((target) => !targets.includes(target))) {
    errors.push('volume_key_unknown');
  }

  return errors;
}

// The image of the first service that mounts the volume key.
export function imageFor(model: ComposeModel, key: string): string | null {
  for (const service of Object.values(model.services)) {
    const mounts = service.volumes ?? [];

    if (service.image && mounts.some((mount) => mount.type === 'volume' && mount.source === key)) {
      return service.image;
    }
  }

  return null;
}

// What `ace volume import` would copy, and why any of it cannot be: reads Docker, changes nothing.
export function createPlan({
  docker,
  inspection,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  trace: Trace;
}) {
  async function inUse(volume: string): Promise<OperationResult<boolean>> {
    const listed = await docker.command(['ps', '--all', '--quiet', '--filter', `volume=${volume}`]);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return toolFailure('docker', 'docker_inspect_failed', listed.data);
    }

    return succeed(listed.data.stdout.trim().length > 0);
  }

  // Only the ID is asked for: an image without labels breaks a template that reads them.
  async function imageExists(image: string): Promise<OperationResult<boolean>> {
    const inspected = await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]);

    if (!inspected.success) {
      return inspected;
    }

    return succeed(processSucceeded(inspected.data));
  }

  // Whether both volumes list the same entries, by the check a copy passes before it is kept.
  async function sameListing(
    source: string,
    target: string,
    image: string,
  ): Promise<OperationResult<boolean>> {
    const listings: string[] = [];

    for (const volume of [source, target]) {
      const listed = await runHelper(docker, {
        image,
        mounts: [`${volume}:/v:ro`],
        script: listingScript,
        deadlineMs: copyDeadlineMs,
      });

      if (!listed.success) {
        return listed;
      }

      listings.push(listed.data.trim());
    }

    return succeed(listings[0] !== '' && listings[0] === listings[1]);
  }

  // Source volumes of the old project by key: Compose's labels first, then the `<project>_<key>`
  // name Compose gives a volume.
  async function sourceVolumes(
    from: string,
    keys: string[],
  ): Promise<OperationResult<Record<string, string>>> {
    const labelled = await inspection.listByLabel('volume', `${projectLabel}=${from}`);

    if (!labelled.success) {
      return labelled;
    }

    const found: Record<string, string> = {};

    for (const volume of labelled.data) {
      const key = volume.Labels?.[volumeLabel];

      if (key && volume.Name) {
        found[key] = volume.Name;
      }
    }

    for (const key of keys.filter((entry) => !found[entry])) {
      const named = await docker.inspect('volume', `${from}_${key}`);

      if (!named.success) {
        return named;
      }

      if (named.data?.Name) {
        found[key] = named.data.Name;
      }
    }

    return succeed(found);
  }

  async function planVolume(
    key: string,
    target: string,
    source: string | null,
    image: string | null,
  ): Promise<OperationResult<VolumePlan & { freeKb: number | null }>> {
    const entry = { key, target, source, image, usedKb: null, freeKb: null, imported: false };

    if (!source) {
      return succeed({ ...entry, problem: 'volume_source_missing' });
    }

    const present = image ? await imageExists(image) : succeed(false);

    if (!present.success) {
      return present;
    }

    if (!image || !present.data) {
      return succeed({ ...entry, problem: 'volume_copy_image_missing' });
    }

    for (const volume of [source, target]) {
      const used = await inUse(volume);

      if (!used.success) {
        return used;
      }

      if (used.data) {
        return succeed({ ...entry, problem: 'volume_in_use' });
      }
    }

    const existing = await docker.inspect('volume', target);

    if (!existing.success) {
      return existing;
    }

    if (existing.data) {
      const first = await runHelper(docker, {
        image,
        mounts: [`${target}:/v:ro`],
        script: firstEntryScript,
      });

      if (!first.success) {
        return first;
      }

      if (first.data.trim()) {
        const same = await sameListing(source, target, image);

        if (!same.success) {
          return same;
        }

        return succeed(
          same.data
            ? { ...entry, imported: true, problem: null }
            : { ...entry, problem: 'volume_not_empty' },
        );
      }
    }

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

    return succeed({ ...entry, usedKb, freeKb, problem: null });
  }

  return operation<PlanInput, ImportPlan>('Volumes.Plan', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...new Set(errors));
    }

    const { composeProject, from, model, map, move } = input;

    const keys = Object.entries(model.volumes)
      .filter(([, volume]) => !volume.external)
      .map(([key]) => key);

    // Target key -> source key: the same key unless --map renames it.
    const sourceKeyOf = Object.fromEntries(keys.map((key) => [key, key]));

    for (const [sourceKey, targetKey] of Object.entries(map)) {
      sourceKeyOf[targetKey] = sourceKey;
    }

    const sources = await sourceVolumes(from, Object.values(sourceKeyOf));

    if (!sources.success) {
      return sources;
    }

    const volumes: VolumePlan[] = [];
    let freeKb: number | null = null;

    for (const key of keys) {
      const planned = await planVolume(
        key,
        `${composeProject}_${key}`,
        sources.data[sourceKeyOf[key]] ?? null,
        imageFor(model, key),
      );

      if (!planned.success) {
        return planned;
      }

      const { freeKb: free, ...entry } = planned.data;

      freeKb = free ?? freeKb;
      volumes.push(entry);
    }

    const taken = new Set(Object.values(sourceKeyOf));

    const unmatched = Object.entries(sources.data)
      .filter(([key]) => !taken.has(key))
      .map(([, name]) => name);

    // With --move each source goes once its copy checks out, so only the largest copy is extra.
    const sizes = volumes.map((volume) => volume.usedKb ?? 0);

    const neededKb = Math.ceil(
      (move ? Math.max(0, ...sizes) : sizes.reduce((a, b) => a + b, 0)) * 1.1,
    );

    const problems = volumes.flatMap((volume) =>
      volume.problem && volume.problem !== 'volume_source_missing' ? [volume.problem] : [],
    );

    if (freeKb !== null && neededKb > freeKb) {
      problems.push('disk_space_insufficient');
    }

    if (!volumes.some((volume) => volume.source)) {
      problems.push('volume_source_missing');
    }

    return succeed({ volumes, unmatched, freeKb, neededKb, problems: [...new Set(problems)] });
  });
}
