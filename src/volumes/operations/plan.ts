import { operation, reject, type RejectionError, rejectTool } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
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
  problem: RejectionError | null;
};

export type ImportPlan = {
  volumes: VolumePlan[];
  // Source volumes no target key takes.
  unmatched: string[];
  freeKb: number | null;
  neededKb: number;
  problems: RejectionError[];
};

const projectLabel = 'com.docker.compose.project';
const volumeLabel = 'com.docker.compose.volume';
const namePattern = /^[a-z0-9][a-z0-9_.-]*$/;

/**
 * Volumes.Plan: what `ace volume import` would copy, and why any of it cannot be; reads Docker,
 * changes nothing.
 *
 * @returns Each volume with its source, size and problem, the sources no key takes, the disk
 * needed and free, and the problems that stop an import.
 * @error `volume_source_invalid`: `from` is not a Compose project name, or is the workspace's own.
 * @error `volume_key_unknown`: a mapping names a target key the Compose model does not declare.
 * @error `docker_inspect_failed`: Docker refused to list the containers of a volume.
 * @error `volume_copy_failed`: a helper container failed, or printed sizes that are not numbers.
 * @error `volume_copy_tool_missing`: the image lacks a tool a helper script needs.
 */
export function createPlan({
  docker,
  inspection,
  trace,
}: {
  docker: Docker;
  inspection: DockerInspection;
  trace: Trace;
}) {
  return operation({
    name: 'Volumes.Plan',
    trace,
    validate,

    async process({ composeProject, from, model, map, move }: PlanInput): Promise<ImportPlan> {
      const keys = Object.entries(model.volumes)
        .filter(([, volume]) => !volume.external)
        .map(([key]) => key);

      // Target key -> source key: the same key unless --map renames it.
      const sourceKeyOf = Object.fromEntries(keys.map((key) => [key, key]));

      for (const [sourceKey, targetKey] of Object.entries(map)) {
        sourceKeyOf[targetKey] = sourceKey;
      }

      const sources = await sourceVolumes(from, Object.values(sourceKeyOf));
      const volumes: VolumePlan[] = [];
      let freeKb: number | null = null;

      for (const key of keys) {
        const { freeKb: free, ...entry } = await planVolume(
          key,
          `${composeProject}_${key}`,
          sources[sourceKeyOf[key]] ?? null,
          imageFor(model, key),
        );

        freeKb = free ?? freeKb;
        volumes.push(entry);
      }

      const taken = new Set(Object.values(sourceKeyOf));

      const unmatched = Object.entries(sources)
        .filter(([key]) => !taken.has(key))
        .map(([, name]) => name);

      // With --move each source goes once its copy checks out, so only the largest copy is extra.
      const sizes = volumes.map((volume) => volume.usedKb ?? 0);

      const neededKb = Math.ceil(
        (move ? Math.max(0, ...sizes) : sizes.reduce((a, b) => a + b, 0)) * 1.1,
      );

      const problems = volumes.flatMap((volume) =>
        volume.problem && volume.problem.id !== 'volume_source_missing' ? [volume.problem.id] : [],
      );

      if (freeKb !== null && neededKb > freeKb) {
        problems.push('disk_space_insufficient');
      }

      if (!volumes.some((volume) => volume.source)) {
        problems.push('volume_source_missing');
      }

      return {
        volumes,
        unmatched,
        freeKb,
        neededKb,
        problems: [...new Set(problems)].map((id) => ({ id })),
      };
    },
  });

  async function inUse(volume: string): Promise<boolean> {
    const listed = await docker.command(['ps', '--all', '--quiet', '--filter', `volume=${volume}`]);

    if (!processSucceeded(listed)) {
      return rejectTool('docker', 'docker_inspect_failed', listed);
    }

    return listed.stdout.trim().length > 0;
  }

  // Only the ID is asked for: an image without labels breaks a template that reads them.
  async function imageExists(image: string): Promise<boolean> {
    return processSucceeded(
      await docker.command(['image', 'inspect', '--format', '{{.Id}}', image]),
    );
  }

  // Whether both volumes list the same entries, by the check a copy passes before it is kept.
  async function sameListing(source: string, target: string, image: string): Promise<boolean> {
    const listings: string[] = [];

    for (const volume of [source, target]) {
      const listed = await runHelper(docker, {
        image,
        mounts: [`${volume}:/v:ro`],
        script: listingScript,
        deadlineMs: copyDeadlineMs,
      });

      listings.push(listed.trim());
    }

    return listings[0] !== '' && listings[0] === listings[1];
  }

  // Source volumes of the old project by key: Compose's labels first, then the `<project>_<key>`
  // name Compose gives a volume.
  async function sourceVolumes(from: string, keys: string[]): Promise<Record<string, string>> {
    const labelled = await inspection.listByLabel('volume', `${projectLabel}=${from}`);
    const found: Record<string, string> = {};

    for (const volume of labelled) {
      const key = volume.Labels?.[volumeLabel];

      if (key && volume.Name) {
        found[key] = volume.Name;
      }
    }

    for (const key of keys.filter((entry) => !found[entry])) {
      const named = await docker.inspect('volume', `${from}_${key}`);

      if (named?.Name) {
        found[key] = named.Name;
      }
    }

    return found;
  }

  async function planVolume(
    key: string,
    target: string,
    source: string | null,
    image: string | null,
  ): Promise<VolumePlan & { freeKb: number | null }> {
    const entry = { key, target, source, image, usedKb: null, freeKb: null, imported: false };

    if (!source) {
      return { ...entry, problem: { id: 'volume_source_missing' } };
    }

    if (!image || !(await imageExists(image))) {
      return { ...entry, problem: { id: 'volume_copy_image_missing' } };
    }

    for (const volume of [source, target]) {
      if (await inUse(volume)) {
        return { ...entry, problem: { id: 'volume_in_use' } };
      }
    }

    const existing = await docker.inspect('volume', target);

    if (existing) {
      const first = await runHelper(docker, {
        image,
        mounts: [`${target}:/v:ro`],
        script: firstEntryScript,
      });

      if (first.trim()) {
        return (await sameListing(source, target, image))
          ? { ...entry, imported: true, problem: null }
          : { ...entry, problem: { id: 'volume_not_empty' } };
      }
    }

    const sizes = await runHelper(docker, {
      image,
      mounts: [`${source}:/v:ro`],
      script: sizeScript,
    });

    const [usedKb, freeKb] = sizes.trim().split('\n').map(Number);

    if (!Number.isFinite(usedKb) || !Number.isFinite(freeKb)) {
      return reject('volume_copy_failed');
    }

    return { ...entry, usedKb, freeKb, problem: null };
  }
}

function validate({ composeProject, from, map, model }: PlanInput) {
  const errors = new Set<string>();

  if (!namePattern.test(from) || from === composeProject) {
    errors.add('volume_source_invalid');
  }

  const targets = Object.keys(model.volumes);

  if (Object.values(map).some((target) => !targets.includes(target))) {
    errors.add('volume_key_unknown');
  }

  if (errors.size) {
    reject(...errors);
  }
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
