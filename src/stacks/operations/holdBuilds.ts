import { join } from '@std/path';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject } from '@/core/operation.ts';
import { ensurePoolDir, askOwner, type SlotOwner, socketPathTooLong } from '@/slots/pool.ts';
import {
  answerConnections,
  fitsSocketPath,
  pause,
  withFileMutex,
} from '@/infrastructure/localSockets.ts';

const lockPollMs = 500;

type HoldBuildsInput = {
  slotsDir: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
  // The input hashes of the images about to be built; each is held, in the same order on every
  // machine process so two processes never wait on each other.
  hashes: string[];
  owner: SlotOwner;
};

/**
 * Stacks.HoldBuilds: waits until no other process builds these hashes, then holds them all, so a
 * copy that waited can reuse what the other built. A hash is held by a socket that answers who
 * builds it, bound under a short-lived mutex so two processes never both take a stale one's place.
 *
 * @returns What releases every hash held; hold it until the builds are done.
 * @error `slot_pool_unusable`: the folder of the build locks cannot be used.
 * @error `slot_pool_unusable:path_too_long`: the lock's socket path does not fit.
 * @error `operation_cancelled`: the run was cancelled while it waited.
 */
export const HoldBuilds = operation({
  name: 'Stacks.HoldBuilds',

  async process({
    slotsDir,
    notice,
    signal,
    hashes,
    owner,
  }: HoldBuildsInput): Promise<() => Promise<void>> {
    const releases: (() => Promise<void>)[] = [];

    const releaseAll = async () => {
      for (const release of releases.reverse()) {
        await release();
      }
    };

    try {
      for (const hash of [...new Set(hashes)].sort()) {
        releases.push(
          await holdBuild({ slotsDir, signal }, hash, owner, (other) =>
            notice({ id: 'build_identical_waiting', stack: other ? other.stack : null }),
          ),
        );
      }
    } catch (error) {
      await releaseAll();

      throw error;
    }

    return releaseAll;
  },
});

async function holdBuild(
  { slotsDir, signal }: Pick<HoldBuildsInput, 'slotsDir' | 'signal'>,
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
