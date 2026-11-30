import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { pruneBuildCache } from '@/stacks/buildCache.ts';
import { imageContent, pruneBuildImages } from '@/stacks/buildImages.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { HoldBuilds } from '@/stacks/operations/holdBuilds.ts';
import { HoldCpus } from '@/stacks/operations/holdCpus.ts';
import { ListBuilds } from '@/stacks/operations/listBuilds.ts';
import { type ComposeModel } from '@/infrastructure/composeModel.ts';
import { inputHash } from '@/stacks/lib/buildInputs.ts';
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
  slotsDir: () => string;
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
 */
export const Build = operation({
  name: 'Stacks.Build',
  context: ({ services }: BuildRequest) => ({ services }),
  validate,

  async process(
    request: BuildRequest,
    {
      hashes,
      cached: firstListing,
    }: { hashes: Map<string, string | null>; cached: CachedBuilds | null },
  ): Promise<BuildResult[]> {
    const {
      docker,
      slotsDir,
      notice,
      signal,
      context,
      model,
      services,
      build,
      force = false,
      wait = true,
    } = request;

    if (!services.length) {
      return [];
    }

    const repository = buildCacheRepository(context.manifest.project.id);

    const owner: SlotOwner = {
      stack: context.composeProject,
      task: `build ${services.join(' ')}`,
    };

    const results: BuildResult[] = [];
    const releases: (() => Promise<void>)[] = [];
    let maintenance: Promise<unknown> | undefined;

    // Tags the image of an identical build with this copy's name; false when there is none.
    const reuse = async (service: string, cached: CachedBuilds): Promise<boolean> => {
      const hash = hashes.get(service);
      const found = hash ? cached.get(hash) : undefined;

      if (!found) {
        return false;
      }

      const started = performance.now();

      await tag(
        { docker },
        `${repository}:${found.tag}`,
        builtImageName(model, context.composeProject, service),
      );

      const seconds = Math.round((performance.now() - started) / 100) / 10;
      results.push({ service, outcome: 'reused', seconds, savedSeconds: found.seconds });
      notice({ id: 'build_image_reused', service, saved: found.seconds });

      return true;
    };

    try {
      let pending = [...services];

      if (firstListing) {
        const left: string[] = [];

        for (const service of pending) {
          if (!(await reuse(service, firstListing))) {
            left.push(service);
          }
        }

        pending = left;
      }

      if (!pending.length) {
        return results;
      }

      // One build of a hash at a time on this machine; a copy that waited reuses what the other built.
      const hashed = pending
        .map((service) => hashes.get(service))
        .filter((hash): hash is string => !!hash);

      if (hashed.length) {
        releases.push(
          await HoldBuilds.execute({ slotsDir, notice, signal, hashes: hashed, owner }),
        );
      }

      if (!force && hashed.length) {
        const cached = await ListBuilds.execute({ docker, repository });
        const left: string[] = [];

        for (const service of pending) {
          if (!(await reuse(service, cached))) {
            left.push(service);
          }
        }

        pending = left;
      }

      if (!pending.length) {
        return results;
      }

      releases.push(
        await HoldCpus.execute({
          docker,
          slotsDir,
          notice,
          signal,
          context,
          services: pending,
          owner,
          wait,
        }),
      );

      maintenance = Promise.all([
        pruneBuildCache(docker, slotsDir(), notice),
        pruneBuildImages(docker, slotsDir(), repository, notice),
      ]);

      // What each service's image holds now, to tell a build that changes nothing. A forced build
      // is asked for knowing that.
      const before = new Map<string, string | null>();

      for (const service of force ? [] : pending) {
        const name = builtImageName(model, context.composeProject, service);
        before.set(service, await imageContent(docker, name));
      }

      const started = performance.now();
      await build(pending);

      const seconds = Math.round((performance.now() - started) / 1000);
      const previous = force ? await cachedBuildsIfListed({ docker }, repository) : null;

      for (const service of pending) {
        const hash = hashes.get(service);
        results.push({ service, outcome: hash ? 'built' : 'unshared', seconds });
      }

      for (const [service, content] of before) {
        const name = builtImageName(model, context.composeProject, service);

        if (content && content === (await imageContent(docker, name))) {
          notice({ id: 'build_image_rebuilt_same', service });
        }
      }

      for (const service of pending.filter((name) => hashes.get(name))) {
        const hash = hashes.get(service) as string;

        await tag(
          { docker },
          builtImageName(model, context.composeProject, service),
          `${repository}:${hash}-${seconds}s`,
        );

        // A forced build replaces the cached one of the same inputs. The old image may still run
        // in a container, so its tag goes with --force; Docker keeps what a container uses.
        const old = previous?.get(hash);

        if (old && old.tag !== `${hash}-${seconds}s`) {
          await tryCommand(docker, ['image', 'rm', '--force', `${repository}:${old.tag}`]);
        }
      }

      notice({ id: 'build_finished', services: pending, seconds });

      return results;
    } finally {
      await maintenance;

      for (const release of releases.reverse()) {
        await release();
      }
    }
  },
});

// After a forced build a listing Docker refuses only means no older build is replaced.
async function cachedBuildsIfListed(
  { docker }: Pick<BuildRequest, 'docker'>,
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

async function tag(
  { docker }: Pick<BuildRequest, 'docker'>,
  source: string,
  target: string,
): Promise<void> {
  const tagged = await docker.command(['image', 'tag', source, target]);

  if (!processSucceeded(tagged)) {
    reject('image_tag_failed');
  }
}

// The hash of each service's inputs and, unless the build is forced, the builds already cached.
async function validate({ docker, context, model, services, force = false }: BuildRequest) {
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
