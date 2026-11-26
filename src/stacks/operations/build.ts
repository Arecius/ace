import type { NoticeSink } from '@/core/notice.ts';
import { join } from '@std/path';
import { operation, reject, Rejection } from '@/core/operation.ts';
import {
  type Docker,
  type EngineCapacity,
  engineCapacity,
  tryCommand,
} from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { pruneBuildCache } from '@/stacks/build-cache.ts';
import { imageContent, pruneBuildImages } from '@/stacks/build-images.ts';
import {
  acquireSlots,
  askOwner,
  ensurePoolDir,
  hostCapacity,
  type SlotOwner,
  socketPathTooLong,
} from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { type ComposeModel } from '@/infrastructure/compose-model.ts';
import { hashLength, inputHash } from '@/stacks/lib/build-inputs.ts';
import { buildCacheRepository, builtImageName } from '@/stacks/lib/build-names.ts';
import {
  answerConnections,
  fitsSocketPath,
  pause,
  withFileMutex,
} from '@/infrastructure/local-sockets.ts';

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

const lockPollMs = 500;

type Cached = Map<string, { tag: string; seconds: number }>;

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
 */
export const Build = operation({
  name: 'Stacks.Build',
  context: ({ services }: BuildRequest) => ({ services }),
  validate,

  async process(
    request: BuildRequest,
    { hashes, cached: firstListing }: { hashes: Map<string, string | null>; cached: Cached | null },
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
    const reuse = async (
      service: string,
      cached: Map<string, { tag: string; seconds: number }>,
    ): Promise<boolean> => {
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
      const hashed = [
        ...new Set(pending.map((service) => hashes.get(service)).filter((hash) => !!hash)),
      ].sort() as string[];

      for (const hash of hashed) {
        releases.push(
          await holdBuild({ slotsDir, signal }, hash, owner, (other) =>
            notice({ id: 'build_identical_waiting', stack: other ? other.stack : null }),
          ),
        );
      }

      if (!force && hashed.length) {
        const cached = await cachedBuilds({ docker }, repository);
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
        await holdCpus({ docker, slotsDir, notice, signal }, context, pending, owner, wait),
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

// Every cached build of the project: its tag and how long it took, by input hash.
async function cachedBuilds(
  { docker }: Pick<BuildRequest, 'docker'>,
  repository: string,
): Promise<Map<string, { tag: string; seconds: number }>> {
  const listed = await docker.command(['image', 'ls', '--format', '{{.Tag}}', repository]);

  if (!processSucceeded(listed)) {
    return reject('image_list_failed');
  }

  const builds = new Map<string, { tag: string; seconds: number }>();

  for (const name of listed.stdout.split('\n').map((line) => line.trim())) {
    const match = /^([0-9a-f]+)-(\d+)s$/.exec(name);

    if (match && match[1].length === hashLength) {
      builds.set(match[1], { tag: name, seconds: Number(match[2]) });
    }
  }

  return builds;
}

// After a forced build a listing Docker refuses only means no older build is replaced.
async function cachedBuildsIfListed(
  deps: Pick<BuildRequest, 'docker'>,
  repository: string,
): Promise<Map<string, { tag: string; seconds: number }> | null> {
  try {
    return await cachedBuilds(deps, repository);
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

// Waits until no other process builds this hash, then holds it: a socket that answers who builds,
// bound under a short-lived mutex so two processes never both take a stale one's place.
async function holdBuild(
  { slotsDir, signal }: Pick<BuildRequest, 'slotsDir' | 'signal'>,
  hash: string,
  owner: SlotOwner,
  onWait: (other: SlotOwner | null) => void,
): Promise<() => Promise<void>> {
  const dir = join(slotsDir(), 'builds');

  if (!(await ensurePoolDir(dir))) {
    return reject('slot_pool_unusable');
  }

  // A socket path holds 103 bytes on macOS: the first 16 hex digits of the key name the lock, as
  // the whole key would not fit under a temp folder as long as macOS's own.
  const path = join(dir, `${hash.slice(0, 16)}.sock`);

  if (!fitsSocketPath(path)) {
    return reject(socketPathTooLong);
  }

  let told = false;

  while (!signal?.aborted) {
    type Attempt = { listener: Deno.UnixListener } | { other: SlotOwner | null };

    const attempt = await withFileMutex<Attempt>(join(dir, 'builds.lock'), async () => {
      const other = await askOwner(path);

      if (other.pid !== null) {
        return { other: other.owner };
      }

      await Deno.remove(path).catch(() => {});

      return { listener: Deno.listen({ transport: 'unix', path }) };
    });

    if ('listener' in attempt) {
      return answerConnections(
        attempt.listener,
        `${JSON.stringify({ owner, pid: Deno.pid })}\n`,
        () => Deno.remove(path).catch(() => {}),
      );
    }

    if (!told) {
      told = true;
      onWait(attempt.other);
    }

    await pause(lockPollMs, signal);
  }

  return reject('operation_cancelled');
}

// The engine's capacity; null when Docker refuses to say.
async function engineCapacityIfKnown(docker: Docker): Promise<EngineCapacity | null> {
  try {
    return await engineCapacity(docker);
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

// Holds the build's cpus from the machine's pool while it runs. A pool Docker cannot size is not
// waited for.
async function holdCpus(
  {
    docker,
    slotsDir,
    notice,
    signal,
  }: Pick<BuildRequest, 'docker' | 'slotsDir' | 'notice' | 'signal'>,
  context: DerivedContext,
  services: string[],
  owner: SlotOwner,
  wait: boolean,
): Promise<() => Promise<void>> {
  const engine = await engineCapacityIfKnown(docker);

  if (!engine) {
    return async () => {};
  }

  const pool = hostCapacity(engine);

  const wanted = services.reduce(
    (sum, service) => sum + (context.manifest.services[service]?.buildCpus ?? 2),
    0,
  );

  try {
    const lease = await acquireSlots(slotsDir(), {
      cpus: Math.min(wanted, pool.cpus),
      capacity: { cpus: pool.cpus },
      ...(signal ? { signal } : {}),
      owner,
      wait,
      onWait: (held) => notice({ id: 'build_slot_waiting', held: held.cpus, capacity: pool.cpus }),
    });

    return lease.release;
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'slot_wait_cancelled')) {
      return reject('operation_cancelled');
    }

    throw error;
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
      ? await cachedBuilds({ docker }, buildCacheRepository(context.manifest.project.id))
      : null;

  return { hashes, cached };
}
