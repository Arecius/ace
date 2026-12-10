import type { NoticeSink } from '@/core/notice.ts';
import { operation } from '@/core/operation.ts';
import { AcquireKey } from '@/slots/operations/acquireKey.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import { slotsFolder } from '@/stacks/queries/slotsFolder.ts';

type HoldBuildsInput = {
  // The slot pool's folder; without it, the machine's.
  slotsDir?: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
  // The input hashes of the images about to be built; each is held, in the same order on every
  // machine process so two processes never wait on each other.
  hashes: string[];
  owner: SlotOwner;
};

/**
 * Stacks.HoldBuilds: waits until no other process builds these hashes, then holds them all, so a
 * copy that waited can reuse what the other built. Each hash is a key of the slot pool's `builds`.
 *
 * @returns What releases every hash held; hold it until the builds are done.
 * @error `slot_pool_unusable`: the folder of the build locks cannot be used.
 * @error `slot_pool_unusable:path_too_long`: the lock's socket path does not fit.
 * @error `operation_cancelled`: the run was cancelled while it waited.
 */
export const HoldBuilds = operation({
  name: 'Stacks.HoldBuilds',
  process,
});

async function process(request: HoldBuildsInput): Promise<() => Promise<void>> {
  const { slotsDir, notice, signal, hashes, owner } = request;
  const releases: (() => Promise<void>)[] = [];
  let dir: string | undefined;

  try {
    for (const hash of [...new Set(hashes)].sort()) {
      dir ??= await slotsFolder(slotsDir);

      releases.push(
        await AcquireKey.execute({
          dir,
          kind: 'builds',
          key: hash,
          owner,
          signal,
          onWait: (other) =>
            notice({ id: 'build_identical_waiting', stack: other ? other.stack : null }),
        }),
      );
    }
  } catch (error) {
    await releaseAll(releases);

    throw error;
  }

  return () => releaseAll(releases);
}

// Releases from the last one held to the first; each release runs once.
async function releaseAll(releases: (() => Promise<void>)[]): Promise<void> {
  for (const release of releases.reverse()) {
    await release();
  }
}
