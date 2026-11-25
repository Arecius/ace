import { join, normalize, relative, resolve } from '@std/path';
import { reject, Rejection, attempt as attemptResult } from '@/core/operation.ts';
import { type Docker, engineCapacity } from '@/infrastructure/docker.ts';
import type { Git } from '@/infrastructure/git.ts';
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
import {
  answerConnections,
  fitsSocketPath,
  pause,
  withFileMutex,
} from '@/infrastructure/local-sockets.ts';

// Shared images are keyed by the resolved build settings, Dockerfile and the local context as
// Docker sees it: working files, modes, directories and symlink text, filtered by Docker's ignore
// rules. Git's index is not a context inventory (and captured Git listings can be truncated).
// Unsupported or unreadable inputs are built without a shared tag, never reused.

export type BuildResult = {
  service: string;
  // reused: tagged from an identical build; built: built now; unshared: built now, its inputs could
  // not be hashed (unreadable files, remote or extra contexts, unsupported ignore rules).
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
  // Runs `compose build` for these services; a refusal is a rejection it raises.
  build: (services: string[]) => Promise<void>;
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

type IgnoreRule = { include: boolean; pattern: string; match: RegExp };

// Docker uses Go filepath patterns, plus **, rooted at the context. A rule also applies to a
// path's parents; later ! rules can include children of an excluded directory.
function ignoreRules(text: string): IgnoreRule[] {
  return text
    .replace(/^\uFEFF/, '')
    .split('\n')
    .flatMap((line) => {
      if (line.startsWith('#') || !line.trim()) {
        return [];
      }

      const include = line.trim().startsWith('!');
      const value = (include ? line.trim().slice(1) : line).trim();

      if (!value) {
        throw new Error('invalid Docker ignore pattern');
      }

      const cleaned = normalize(value);
      const pattern = cleaned.replace(/^\//, '').replace(/\/$/, '');

      if (!pattern || pattern === '!') {
        throw new Error('invalid Docker ignore pattern');
      }

      if (pattern === '.') {
        return [];
      }

      let expression = '^';

      for (let i = 0; i < pattern.length; i += 1) {
        const char = pattern[i];

        if (char === '*' && pattern[i + 1] === '*') {
          i += 1;

          if (pattern[i + 1] === '/') {
            i += 1;
          }

          const suffix = pattern.slice(i + 1);
          const literalSuffix = i === 1 && !/[*?\\[\]]/.test(suffix);

          expression +=
            i === pattern.length - 1 || (literalSuffix && pattern[2] !== '/') ? '.*' : '(?:.*/)?';
        } else if (char === '*') {
          expression += '[^/]*';
        } else if (char === '?') {
          expression += '[^/]';
        } else if (char === '\\') {
          i += 1;

          if (i === pattern.length || /[a-z0-9]/i.test(pattern[i])) {
            throw new Error('invalid Docker ignore escape');
          }

          expression += pattern[i].replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
        } else if (char === '[') {
          const end = pattern.indexOf(']', i + 1);
          const content = pattern.slice(i + 1, end);

          // Simple Go character classes have the same grammar here. Escaped or nested classes
          // need a Go parser; refuse sharing rather than treating them as different patterns.
          if (end === -1 || !content || /[\\[]/.test(content)) {
            throw new Error('unsupported Docker ignore character class');
          }

          expression += pattern.slice(i, end + 1);
          i = end;
        } else if (char === '^') {
          // Moby's regexp compiler treats this differently from a literal filepath pattern.
          throw new Error('unsupported Docker ignore caret');
        } else if (char === ']') {
          throw new Error('invalid Docker ignore character class');
        } else {
          expression += char.replace(/[.+()|{}$^]/g, '\\$&');
        }
      }

      return [{ include, pattern, match: new RegExp(`${expression}$`, 'u') }];
    });
}

function ignored(path: string, rules: IgnoreRule[]): boolean {
  const parts = path.split('/');
  const parents = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  let excluded = false;

  for (const rule of rules) {
    if (rule.include === excluded && parents.some((parent) => rule.match.test(parent))) {
      excluded = !rule.include;
    }
  }

  return excluded;
}

async function optionalText(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return null;
    }

    throw error;
  }
}

async function contextFiles(folder: string, rules: IgnoreRule[]): Promise<unknown[]> {
  const files: unknown[] = [];

  async function walk(directory: string, prefix: string): Promise<void> {
    const entries = (await Array.fromAsync(Deno.readDir(directory))).sort((a, b) =>
      a.name < b.name ? -1 : Number(a.name > b.name),
    );

    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const excluded = ignored(path, rules);
      const full = join(directory, entry.name);

      const includedChild = rules.some((rule) => {
        const rulePrefix = rule.pattern.split(/[*?\\[\]]/)[0];

        return rule.include && (rulePrefix.startsWith(`${path}/`) || path.startsWith(rulePrefix));
      });

      if (!excluded || (entry.isDirectory && includedChild)) {
        const info = await Deno.lstat(full);

        if (!excluded) {
          const metadata = [path, (info.mode ?? 0) % 0o10000, info.uid, info.gid];

          if (info.isSymlink) {
            files.push([...metadata, 'link', await Deno.readLink(full)]);
          } else if (info.isFile && (info.nlink ?? 1) === 1) {
            files.push([...metadata, 'file', await sha256(await Deno.readFile(full))]);
          } else if (info.isDirectory) {
            files.push([...metadata, 'directory']);
          } else {
            throw new Error('unsupported context entry');
          }
        }

        if (info.isDirectory) {
          await walk(full, path);
        }
      }
    }
  }

  await walk(folder, '');

  return files;
}

export function createSharedBuilds({ docker, slotsDir, notice, signal }: SharedBuildsDependencies) {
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

    const declaredFolder = typeof build.context === 'string' ? build.context : '.';

    // Remote and additional contexts need their own immutable identity. Without one, build.
    if (
      /^(?:[a-z][a-z0-9+.-]*:|git@)/i.test(declaredFolder) ||
      (build.additional_contexts && Object.keys(build.additional_contexts).length) ||
      (build.args && Object.values(build.args).some((value) => value === null)) ||
      (build.secrets && Object.keys(build.secrets).length) ||
      (build.ssh && Object.keys(build.ssh).length)
    ) {
      return null;
    }

    try {
      const folder = resolve(context.project.root, declaredFolder);
      let dockerfile: string | null = null;
      let ignore: string | null = null;

      if (typeof build.dockerfile_inline !== 'string') {
        const path = resolve(
          folder,
          typeof build.dockerfile === 'string' ? build.dockerfile : 'Dockerfile',
        );

        dockerfile = await sha256(await Deno.readFile(path));
        ignore = await optionalText(`${path}.dockerignore`);
        build.dockerfile = relative(folder, path);
      }

      ignore ??= await optionalText(join(folder, '.dockerignore'));
      const files = await contextFiles(folder, ignoreRules(ignore ?? ''));
      delete build.context;

      return (
        await sha256(
          JSON.stringify(
            canonical({
              version: 3,
              // Compose's service platform also selects the build target, outside build settings.
              platform: model.services[service]?.platform ?? null,
              build,
              dockerfile,
              ignore,
              files,
            }),
          ),
        )
      ).slice(0, hashLength);
    } catch {
      // Hashing is only an optimization. Unreadable files, invalid ignore rules and unsupported
      // filesystem entries must never turn a partial inventory into a reusable image tag.
      return null;
    }
  }

  // Every cached build of the project: its tag and how long it took, by input hash.
  async function cachedBuilds(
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
    repository: string,
  ): Promise<Map<string, { tag: string; seconds: number }> | null> {
    try {
      return await cachedBuilds(repository);
    } catch (error) {
      if (error instanceof Rejection) {
        return null;
      }

      throw error;
    }
  }

  async function tag(source: string, target: string): Promise<void> {
    const tagged = await docker.command(['image', 'tag', source, target]);

    if (!processSucceeded(tagged)) {
      reject('image_tag_failed');
    }
  }

  // Waits until no other process builds this hash, then holds it: a socket that answers who builds,
  // bound under a short-lived mutex so two processes never both take a stale one's place.
  async function holdBuild(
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

  // Holds the build's cpus from the machine's pool while it runs. A pool Docker cannot size is not
  // waited for.
  async function holdCpus(
    context: DerivedContext,
    services: string[],
    owner: SlotOwner,
    wait: boolean,
  ): Promise<() => Promise<void>> {
    const engine = await attemptResult(null, () => engineCapacity(docker));

    if (!engine.success) {
      return async () => {};
    }

    const pool = hostCapacity(engine.data);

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
        onWait: (held) =>
          notice(
            `[build] waiting for a machine slot: ${held.cpus} of ${pool.cpus} CPUs held by other runs`,
          ),
      });

      return lease.release;
    } catch (error) {
      if (
        error instanceof Rejection &&
        error.errors.some(({ id }) => id === 'slot_wait_cancelled')
      ) {
        return reject('operation_cancelled');
      }

      throw error;
    }
  }

  // The outcome of each service's image: reused from an identical build, or built now. Rejects
  // with `image_list_failed`, `image_tag_failed`, `slot_pool_unusable`,
  // `slot_pool_unusable:path_too_long`, `operation_cancelled`, what the slot pool refused, or
  // whatever `build` rejects with.
  async function prepare(request: BuildRequest): Promise<BuildResult[]> {
    const { context, model, services, build, force = false, wait = true } = request;

    if (!services.length) {
      return [];
    }

    const repository = buildCacheRepository(context.manifest.project.id);
    const owner: SlotOwner = { stack: context.composeProject, task: `build ${services.join(' ')}` };
    const results: BuildResult[] = [];
    const releases: (() => Promise<void>)[] = [];
    let maintenance: Promise<unknown> | undefined;

    const hashes = new Map<string, string | null>();

    for (const service of services) {
      hashes.set(service, await inputHash(context, model, service));
    }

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
        `${repository}:${found.tag}`,
        builtImageName(model, context.composeProject, service),
      );

      const seconds = Math.round((performance.now() - started) / 100) / 10;
      results.push({ service, outcome: 'reused', seconds, savedSeconds: found.seconds });
      notice(
        `[build] reused the ${service} image from an identical build (saved about ${found.seconds}s)`,
      );

      return true;
    };

    try {
      let pending = [...services];

      if (!force) {
        const cached = await cachedBuilds(repository);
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

      // One build of a hash at a time on this machine; a copy that waited reuses what the other built.
      const hashed = [
        ...new Set(pending.map((service) => hashes.get(service)).filter((hash) => !!hash)),
      ].sort() as string[];

      for (const hash of hashed) {
        releases.push(
          await holdBuild(hash, owner, (other) =>
            notice(
              `[build] waiting for an identical build${other ? ` by ${other.stack}` : ''} to finish`,
            ),
          ),
        );
      }

      if (!force && hashed.length) {
        const cached = await cachedBuilds(repository);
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

      releases.push(await holdCpus(context, pending, owner, wait));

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
      const previous = force ? await cachedBuildsIfListed(repository) : null;

      for (const service of pending) {
        const hash = hashes.get(service);
        results.push({ service, outcome: hash ? 'built' : 'unshared', seconds });
      }

      for (const [service, content] of before) {
        const name = builtImageName(model, context.composeProject, service);

        if (content && content === (await imageContent(docker, name))) {
          notice(
            `[build] the ${service} image was built again and came out the same: a file its build does not use changed. A .dockerignore that lets through only what the Dockerfile copies avoids this build`,
          );
        }
      }

      for (const service of pending.filter((name) => hashes.get(name))) {
        const hash = hashes.get(service) as string;

        await tag(
          builtImageName(model, context.composeProject, service),
          `${repository}:${hash}-${seconds}s`,
        );

        // A forced build replaces the cached one of the same inputs. The old image may still run
        // in a container, so its tag goes with --force; Docker keeps what a container uses.
        const old = previous?.get(hash);

        if (old && old.tag !== `${hash}-${seconds}s`) {
          await attemptResult(null, () =>
            docker.command(['image', 'rm', '--force', `${repository}:${old.tag}`]),
          );
        }
      }

      notice(`[build] built ${pending.join(', ')} in ${seconds}s`);

      return results;
    } finally {
      await maintenance;

      for (const release of releases.reverse()) {
        await release();
      }
    }
  }

  return { prepare, inputHash };
}

export type SharedBuilds = ReturnType<typeof createSharedBuilds>;
