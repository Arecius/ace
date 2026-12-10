import { TagImage } from '@/docker/operations/tagImage.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { FetchImageContent } from '@/docker/operations/fetchImageContent.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Docker, ComposeModel } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { PruneBuildCache } from '@/stacks/operations/pruneBuildCache.ts';
import { PruneBuildImages } from '@/stacks/operations/pruneBuildImages.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { HoldBuilds } from '@/stacks/operations/holdBuilds.ts';
import { HoldCpus } from '@/stacks/operations/holdCpus.ts';
import { ListBuilds } from '@/stacks/operations/listBuilds.ts';
import type { BuiltImages, BuiltServices } from '@/stacks/lib/builtImages.ts';
import { inputHash } from '@/stacks/queries/inputHash.ts';
import { slotsFolder } from '@/stacks/queries/slotsFolder.ts';
import { buildCacheRepository, builtImageName } from '@/stacks/lib/buildNames.ts';
import type { CachedBuilds } from '@/stacks/lib/cachedBuilds.ts';

export type BuildResult = {
  service: string;
  // reused: tagged from an identical build; built: built now; unshared: built now, its inputs could
  // not be hashed (unreadable files, remote or extra contexts, unsupported ignore rules).
  outcome: 'reused' | 'built' | 'unshared';
  seconds: number;
  // A reused image: how long its build took when it was built.
  savedSeconds?: number;
};

// What the builds shared between copies of a project need from the machine; a caller that has
// them hands them to every build, one that has none builds without sharing.
export type BuildDependencies = {
  docker: Docker;
  // The slot pool's folder; without it, the machine's.
  slotsDir?: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
};

export type BuildRequest = BuildDependencies & {
  context: DerivedContext;
  model: ComposeModel;
  services: string[];
  // Runs `compose build` for these services; a refusal is a rejection it raises.
  build: (services: string[]) => Promise<void>;
  // `ace up --build`: build even when an identical image exists.
  force?: boolean;
  // false takes the build's cpus at once, over the pool's capacity if need be.
  wait?: boolean;
};

type ValidatedBuild = { hashes: Map<string, string | null>; cached: CachedBuilds | null };

// What one run of the operation shares among its steps.
type BuildRun = {
  request: BuildRequest;
  hashes: Map<string, string | null>;
  repository: string;
  owner: SlotOwner;
};

// The services given their image from an identical build, and those still to build.
type Reuse = { reused: BuildResult[]; pending: string[] };

/**
 * Stacks.Build: gives each service its image: reused from an identical build of this project (by
 * the hash of its build inputs, which any copy of the project may have made), or built now with
 * `build`. Only one process builds a hash at a time on the machine, and a build holds its cpus
 * from the machine's pool while it runs.
 *
 * @returns The outcome of each service's image.
 * @error `image_list_failed`: Docker could not list the project's cached builds.
 * @error `image_tag_failed`: Docker could not tag an image.
 * @error `slot_pool_unusable`: the folder of the build locks cannot be used.
 * @error `slot_pool_unusable:path_too_long`: the lock's socket path does not fit.
 * @error `operation_cancelled`: the run was cancelled while it waited.
 * @error What the slot pool refused, or whatever `build` rejects with.
 *
 * The locks and the cpus are held by `Stacks.HoldBuilds` and `Stacks.HoldCpus`, the listing of
 * cached builds is `Stacks.ListBuilds`; each raises its own refusals, listed above.
 * The machine's build maintenance, `Stacks.PruneBuildCache` and `Stacks.PruneBuildImages`, runs
 * beside the build and never fails it.
 */
export const Build = operation({
  name: 'Stacks.Build',
  context: ({ services }: BuildRequest) => ({ services }),
  validate,
  process,
});

// The hash of each service's inputs and, unless the build is forced, the builds already cached.
async function validate(request: BuildRequest): Promise<ValidatedBuild> {
  const { docker, context, model, services, force = false } = request;
  const hashes = new Map<string, string | null>();

  for (const service of services) {
    hashes.set(service, await inputHash(context, model, service));
  }

  const cached =
    services.length && !force
      ? await ListBuilds.execute({
          docker,
          repository: buildCacheRepository(context.manifest.project.id),
        })
      : null;

  return { hashes, cached };
}

async function process(request: BuildRequest, loaded: ValidatedBuild): Promise<BuildResult[]> {
  const { context, services } = request;
  const { hashes, cached } = loaded;

  if (!services.length) {
    return [];
  }

  const run: BuildRun = {
    request,
    hashes,
    repository: buildCacheRepository(context.manifest.project.id),
    owner: { stack: context.composeProject, task: `build ${services.join(' ')}` },
  };

  const first = cached ? await reuseCached(run, services, cached) : nothingReused(services);

  if (!first.pending.length) {
    return first.reused;
  }

  return holdBuildsAndBuild(run, first);
}

// One build of a hash at a time on this machine; a copy that waited reuses what the other built.
async function holdBuildsAndBuild(run: BuildRun, first: Reuse): Promise<BuildResult[]> {
  const { request, hashes, owner, repository } = run;
  const { docker, slotsDir, notice, signal, force = false } = request;
  const hashed = first.pending.map((service) => hashes.get(service)).filter(isHash);

  const releaseBuilds = hashed.length
    ? await HoldBuilds.execute({ slotsDir, notice, signal, hashes: hashed, owner })
    : null;

  try {
    const second =
      !force && hashed.length
        ? await reuseCached(run, first.pending, await ListBuilds.execute({ docker, repository }))
        : nothingReused(first.pending);

    const reused = [...first.reused, ...second.reused];

    if (!second.pending.length) {
      return reused;
    }

    return [...reused, ...(await buildHoldingCpus(run, second.pending))];
  } finally {
    await releaseBuilds?.();
  }
}

// Holds the cpus of the build, and the machine's cache maintenance runs beside it.
async function buildHoldingCpus(run: BuildRun, pending: string[]): Promise<BuildResult[]> {
  const { request, owner, repository } = run;
  const { docker, slotsDir, notice, signal, context, wait = true } = request;

  const releaseCpus = await HoldCpus.execute({
    docker,
    slotsDir,
    notice,
    signal,
    context,
    services: pending,
    owner,
    wait,
  });

  const dir = await slotsFolder(slotsDir);

  const maintenance = Promise.all([
    PruneBuildCache.execute({ docker, dir, notice }),
    PruneBuildImages.execute({ docker, dir, repository, notice }),
  ]);

  try {
    return await buildAndTag(run, pending);
  } finally {
    await maintenance;
    await releaseCpus();
  }
}

async function buildAndTag(run: BuildRun, pending: string[]): Promise<BuildResult[]> {
  const { request, hashes, repository } = run;
  const { docker, notice, context, model, build, force = false } = request;

  // What each service's image holds now, to tell a build that changes nothing. A forced build
  // is asked for knowing that.
  const images: BuiltImages = { docker, model, composeProject: context.composeProject, repository };
  const before = await imageContents(images, force ? [] : pending);

  const started = performance.now();
  await build(pending);

  const seconds = Math.round((performance.now() - started) / 1000);
  const previous = force ? await cachedBuildsIfListed(docker, repository) : null;
  const results = pending.map((service) => builtResult(hashes, service, seconds));

  await reportUnchanged(images, notice, before);
  await tagBuilt(images, { hashes, services: pending, seconds, previous });

  notice({ id: 'build_finished', services: pending, seconds });

  return results;
}

// Tags the images of an identical build with this copy's names; the services that had none are
// left pending.
async function reuseCached(
  run: BuildRun,
  services: string[],
  cached: CachedBuilds,
): Promise<Reuse> {
  const reused: BuildResult[] = [];
  const pending: string[] = [];

  for (const service of services) {
    const result = await reuseImage(run, service, cached);

    if (result) {
      reused.push(result);
    } else {
      pending.push(service);
    }
  }

  return { reused, pending };
}

function nothingReused(pending: string[]): Reuse {
  return { reused: [], pending: [...pending] };
}

// Tags the image of an identical build with this copy's name; null when there is none.
async function reuseImage(
  run: BuildRun,
  service: string,
  cached: CachedBuilds,
): Promise<BuildResult | null> {
  const { request, hashes, repository } = run;
  const { docker, notice, context, model } = request;
  const hash = hashes.get(service);
  const found = hash ? cached.get(hash) : undefined;

  if (!found) {
    return null;
  }

  const started = performance.now();

  await tagImage(
    docker,
    `${repository}:${found.tag}`,
    builtImageName(model, context.composeProject, service),
  );

  const seconds = Math.round((performance.now() - started) / 100) / 10;
  notice({ id: 'build_image_reused', service, saved: found.seconds });

  return { service, outcome: 'reused', seconds, savedSeconds: found.seconds };
}

function builtResult(
  hashes: Map<string, string | null>,
  service: string,
  seconds: number,
): BuildResult {
  return { service, outcome: hashes.get(service) ? 'built' : 'unshared', seconds };
}

function isHash(hash: string | null | undefined): hash is string {
  return !!hash;
}

async function tagImage(docker: Docker, source: string, target: string): Promise<void> {
  const tagged = await TagImage.execute({ docker, source, target });

  if (!processSucceeded(tagged)) {
    reject('image_tag_failed');
  }
}

// After a forced build a listing Docker refuses only means no older build is replaced.
async function cachedBuildsIfListed(
  docker: Docker,
  repository: string,
): Promise<CachedBuilds | null> {
  try {
    return await ListBuilds.execute({ docker, repository });
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

// What each service's image holds now.
async function imageContents(
  images: BuiltImages,
  services: string[],
): Promise<Map<string, string | null>> {
  const { docker, model, composeProject } = images;
  const contents = new Map<string, string | null>();

  for (const service of services) {
    const name = builtImageName(model, composeProject, service);
    contents.set(service, await imageContent(docker, name));
  }

  return contents;
}

// A build that left an image as it was, which the user is told.
async function reportUnchanged(
  images: BuiltImages,
  notice: NoticeSink,
  before: Map<string, string | null>,
): Promise<void> {
  const { docker, model, composeProject } = images;

  for (const [service, content] of before) {
    const name = builtImageName(model, composeProject, service);

    if (content && content === (await imageContent(docker, name))) {
      notice({ id: 'build_image_rebuilt_same', service });
    }
  }
}

async function tagBuilt(images: BuiltImages, built: BuiltServices): Promise<void> {
  const { docker, model, composeProject, repository } = images;
  const { hashes, services, seconds, previous } = built;

  for (const service of services.filter((name) => hashes.get(name))) {
    const hash = hashes.get(service) as string;

    await tagImage(
      docker,
      builtImageName(model, composeProject, service),
      `${repository}:${hash}-${seconds}s`,
    );

    // A forced build replaces the cached one of the same inputs. The old image may still run
    // in a container, so its tag goes with --force; Docker keeps what a container uses.
    const old = previous?.get(hash);

    if (old && old.tag !== `${hash}-${seconds}s`) {
      await RemoveImages.execute({
        docker,
        ids: [`${repository}:${old.tag}`],
        output: 'outcome',
        force: true,
        bestEffort: true,
      });
    }
  }
}

// What an image holds, apart from its id and dates: null when there is no such image.
function imageContent(docker: Docker, name: string): Promise<string | null> {
  return FetchImageContent.execute({ docker, name, bestEffort: true });
}
