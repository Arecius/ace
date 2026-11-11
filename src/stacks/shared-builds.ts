import { isAbsolute, join, relative, resolve } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { type Docker, engineCapacity } from '@/infrastructure/docker.ts';
import type { Git } from '@/infrastructure/git.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { pruneBuildCache } from '@/stacks/build-cache.ts';
import type { ComposeModel } from '@/stacks/plan.ts';
import {
  acquireSlots,
  answerConnections,
  askOwner,
  ensurePoolDir,
  hostCapacity,
  pause,
  type SlotOwner,
  withFileMutex,
} from '@/tasks/slot-pool.ts';
import type { DerivedContext } from '@/workspaces/operations/derive.ts';

// Image builds shared between the copies of one project (its default folder and its workspaces).
//
// A build's inputs are hashed: the service's build settings as Compose resolved them, with paths
// made relative to the copy's root, the Dockerfile, and every file Git sees in the build folder
// (tracked, changed or untracked and not ignored). After a build, Ace tags the image
// `ace-build-<project id>:<hash>-<seconds>s`, so the tag itself says how long the build took and no
// record is kept anywhere else. A copy whose inputs hash the same tags that image with the name its
// Compose project expects instead of building it again.
//
// Files Git ignores are not inputs: a build that copies one of them can reuse an image built with
// another version of it, which `ace up --build` rebuilds.

export type BuildResult = {
  service: string;
  // reused: tagged from an identical build; built: built now; unshared: built now, its inputs could
  // not be hashed (no Git, a remote build folder, extra build folders).
  outcome: 'reused' | 'built' | 'unshared';
  seconds: number;
  // A reused image: how long its build took when it was built.
  savedSeconds?: number;
};

type SharedBuildsDependencies = {
  docker: Docker;
  git: Git;
  slotsDir: () => string;
  notice: (line: string) => void;
  signal?: AbortSignal;
};

type BuildRequest = {
  context: DerivedContext;
  model: ComposeModel;
  services: string[];
  // Runs `compose build` for these services.
  build: (services: string[]) => Promise<OperationResult<void>>;
  // `ace up --build`: build even when an identical image exists.
  force?: boolean;
  // false takes the build's cpus at once, over the pool's capacity if need be.
  wait?: boolean;
};

const hashLength = 32;
const lockPollMs = 500;

export const buildCacheRepository = (projectId: string) => `ace-build-${projectId}`;

// The name Compose gives a service's built image: the service's own `image`, which the isolation
// check keeps under the Compose project, or `<project>-<service>`.
export const builtImageName = (model: ComposeModel, composeProject: string, service: string) =>
  model.services[service]?.image ?? `${composeProject}-${service}`;

async function sha256(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }

  return value;
}

// A changed file stands for its content and whether it runs; a deleted one for its absence.
async function workingFile(folder: string, path: string): Promise<string> {
  const full = join(folder, path);

  try {
    const info = await Deno.lstat(full);

    if (info.isSymlink) {
      return `link ${await Deno.readLink(full)}`;
    }

    if (!info.isFile) {
      return 'other';
    }

    // Any execute bit: the mode modulo 0o1000, read as octal digits, has an odd one.
    const executable = /[1357]/.test(((info.mode ?? 0) % 0o1000).toString(8));

    return `${executable ? 'exec' : 'file'} ${await sha256(await Deno.readFile(full))}`;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return 'deleted';
    }

    throw error;
  }
}

export function createSharedBuilds({
  docker,
  git,
  slotsDir,
  notice,
  signal,
}: SharedBuildsDependencies) {
  // The hash of one service's build inputs, or null when they cannot be read.
  async function inputHash(
    context: DerivedContext,
    model: ComposeModel,
    service: string,
  ): Promise<string | null> {
    const declared = model.services[service]?.build;

    if (!declared) {
      return null;
    }

    const build: Record<string, unknown> =
      typeof declared === 'string' ? { context: declared } : { ...declared };

    const folder = typeof build.context === 'string' ? build.context : context.project.root;
    const extra = build.additional_contexts;

    if (!isAbsolute(folder) || (extra && Object.keys(extra).length)) {
      return null;
    }

    const files = await git.buildFiles(folder);

    if (!files.success || !files.data) {
      return null;
    }

    const changed = new Map(
      await Promise.all(
        files.data.changed.map(async (path) => [path, await workingFile(folder, path)] as const),
      ),
    );

    let dockerfile: string | null = null;

    if (typeof build.dockerfile_inline !== 'string') {
      const path = resolve(
        folder,
        typeof build.dockerfile === 'string' ? build.dockerfile : 'Dockerfile',
      );

      try {
        dockerfile = await sha256(await Deno.readFile(path));
      } catch {
        return null;
      }

      build.dockerfile = relative(context.project.root, path);
    }

    delete build.context;
    delete build.labels;

    return (
      await sha256(
        JSON.stringify(
          canonical({
            version: 1,
            folder: relative(context.project.root, folder),
            build,
            dockerfile,
            tracked: files.data.tracked,
            changed: [...changed].sort(([a], [b]) => a.localeCompare(b, 'en')),
          }),
        ),
      )
    ).slice(0, hashLength);
  }

  // Every cached build of the project: its tag and how long it took, by input hash.
  async function cachedBuilds(
    repository: string,
  ): Promise<OperationResult<Map<string, { tag: string; seconds: number }>>> {
    const listed = await docker.command(['image', 'ls', '--format', '{{.Tag}}', repository]);

    if (!listed.success) {
      return listed;
    }

    if (!processSucceeded(listed.data)) {
      return fail('image_list_failed');
    }

    const builds = new Map<string, { tag: string; seconds: number }>();

    for (const name of listed.data.stdout.split('\n').map((line) => line.trim())) {
      const match = /^([0-9a-f]+)-(\d+)s$/.exec(name);

      if (match && match[1].length === hashLength) {
        builds.set(match[1], { tag: name, seconds: Number(match[2]) });
      }
    }

    return succeed(builds);
  }

  async function tag(source: string, target: string): Promise<OperationResult<void>> {
    const tagged = await docker.command(['image', 'tag', source, target]);

    if (!tagged.success) {
      return tagged;
    }

    return processSucceeded(tagged.data) ? succeed(undefined) : fail('image_tag_failed');
  }

  // Waits until no other process builds this hash, then holds it: a socket that answers who builds,
  // bound under a short-lived mutex so two processes never both take a stale one's place.
  async function holdBuild(
    hash: string,
    owner: SlotOwner,
    onWait: (other: SlotOwner | null) => void,
  ): Promise<OperationResult<() => Promise<void>>> {
    const dir = join(slotsDir(), 'builds');

    if (!(await ensurePoolDir(dir))) {
      return fail('slot_pool_unusable');
    }

    const path = join(dir, `${hash}.sock`);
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
        return succeed(
          answerConnections(attempt.listener, `${JSON.stringify({ owner, pid: Deno.pid })}\n`, () =>
            Deno.remove(path).catch(() => {}),
          ),
        );
      }

      if (!told) {
        told = true;
        onWait(attempt.other);
      }

      await pause(lockPollMs, signal);
    }

    return fail('operation_cancelled');
  }

  // Holds the build's cpus from the machine's pool while it runs. A pool Docker cannot size is not
  // waited for.
  async function holdCpus(
    context: DerivedContext,
    services: string[],
    owner: SlotOwner,
    wait: boolean,
  ): Promise<OperationResult<() => Promise<void>>> {
    const engine = await engineCapacity(docker);

    if (!engine.success) {
      return succeed(async () => {});
    }

    const pool = hostCapacity(engine.data);

    if (!pool.success) {
      return pool;
    }

    const wanted = services.reduce(
      (sum, service) => sum + (context.manifest.services[service]?.buildCpus ?? 2),
      0,
    );

    const lease = await acquireSlots(slotsDir(), {
      cpus: Math.min(wanted, pool.data.cpus),
      capacity: { cpus: pool.data.cpus },
      ...(signal ? { signal } : {}),
      owner,
      wait,
      onWait: (held) =>
        notice(
          `[build] waiting for a machine slot: ${held.cpus} of ${pool.data.cpus} CPUs held by other runs`,
        ),
    });

    if (!lease.success) {
      return lease.errors.includes('slot_wait_cancelled') ? fail('operation_cancelled') : lease;
    }

    return succeed(lease.data.release);
  }

  async function prepare(request: BuildRequest): Promise<OperationResult<BuildResult[]>> {
    const { context, model, services, build, force = false, wait = true } = request;

    if (!services.length) {
      return succeed([]);
    }

    const repository = buildCacheRepository(context.manifest.project.id);
    const owner: SlotOwner = { stack: context.composeProject, task: `build ${services.join(' ')}` };
    const results: BuildResult[] = [];
    const releases: (() => Promise<void>)[] = [];
    let cacheMaintenance: Promise<void> | undefined;

    const hashes = new Map<string, string | null>();

    for (const service of services) {
      hashes.set(service, await inputHash(context, model, service));
    }

    // Tags the image of an identical build with this copy's name; false when there is none.
    const reuse = async (
      service: string,
      cached: Map<string, { tag: string; seconds: number }>,
    ): Promise<OperationResult<boolean>> => {
      const hash = hashes.get(service);
      const found = hash ? cached.get(hash) : undefined;

      if (!found) {
        return succeed(false);
      }

      const started = performance.now();

      const tagged = await tag(
        `${repository}:${found.tag}`,
        builtImageName(model, context.composeProject, service),
      );

      if (!tagged.success) {
        return tagged;
      }

      const seconds = Math.round((performance.now() - started) / 100) / 10;
      results.push({ service, outcome: 'reused', seconds, savedSeconds: found.seconds });
      notice(
        `[build] reused the ${service} image from an identical build (saved about ${found.seconds}s)`,
      );

      return succeed(true);
    };

    try {
      let pending = [...services];

      if (!force) {
        const cached = await cachedBuilds(repository);

        if (!cached.success) {
          return cached;
        }

        const left: string[] = [];

        for (const service of pending) {
          const reused = await reuse(service, cached.data);

          if (!reused.success) {
            return reused;
          }

          if (!reused.data) {
            left.push(service);
          }
        }

        pending = left;
      }

      if (!pending.length) {
        return succeed(results);
      }

      // One build of a hash at a time on this machine; a copy that waited reuses what the other built.
      const hashed = [
        ...new Set(pending.map((service) => hashes.get(service)).filter((hash) => !!hash)),
      ].sort() as string[];

      for (const hash of hashed) {
        const held = await holdBuild(hash, owner, (other) =>
          notice(
            `[build] waiting for an identical build${other ? ` by ${other.stack}` : ''} to finish`,
          ),
        );

        if (!held.success) {
          return held;
        }

        releases.push(held.data);
      }

      if (!force && hashed.length) {
        const cached = await cachedBuilds(repository);

        if (!cached.success) {
          return cached;
        }

        const left: string[] = [];

        for (const service of pending) {
          const reused = await reuse(service, cached.data);

          if (!reused.success) {
            return reused;
          }

          if (!reused.data) {
            left.push(service);
          }
        }

        pending = left;
      }

      if (!pending.length) {
        return succeed(results);
      }

      const cpus = await holdCpus(context, pending, owner, wait);

      if (!cpus.success) {
        return cpus;
      }

      releases.push(cpus.data);

      cacheMaintenance = pruneBuildCache(docker, slotsDir(), notice);
      const started = performance.now();
      const built = await build(pending);

      if (!built.success) {
        return built;
      }

      const seconds = Math.round((performance.now() - started) / 1000);
      const previous = force ? await cachedBuilds(repository) : null;

      for (const service of pending) {
        const hash = hashes.get(service);
        results.push({ service, outcome: hash ? 'built' : 'unshared', seconds });
      }

      for (const service of pending.filter((name) => hashes.get(name))) {
        const hash = hashes.get(service) as string;

        const tagged = await tag(
          builtImageName(model, context.composeProject, service),
          `${repository}:${hash}-${seconds}s`,
        );

        if (!tagged.success) {
          return tagged;
        }

        // A forced build replaces the cached one of the same inputs. The old image may still run
        // in a container, so its tag goes with --force; Docker keeps what a container uses.
        const old = previous?.success ? previous.data.get(hash) : undefined;

        if (old && old.tag !== `${hash}-${seconds}s`) {
          await docker.command(['image', 'rm', '--force', `${repository}:${old.tag}`]);
        }
      }

      notice(`[build] built ${pending.join(', ')} in ${seconds}s`);

      return succeed(results);
    } finally {
      await cacheMaintenance;

      for (const release of releases.reverse()) {
        await release();
      }
    }
  }

  return { prepare, inputHash };
}

export type SharedBuilds = ReturnType<typeof createSharedBuilds>;
