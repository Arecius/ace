import { join } from '@std/path';
import { isListening, lockHeld } from '@/infrastructure/localSockets.ts';
import { holderByName, holderLock } from '@/slots/lib/holderNames.ts';
import type { SlotAmount } from '@/slots/pool.ts';

export type LiveHolder = SlotAmount & { path: string };

// The holders whose process still lives, in units; the files of the others are removed.
export async function liveHolders(dir: string): Promise<LiveHolder[]> {
  let entries: Deno.DirEntry[];

  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return [];
    }

    throw error;
  }

  const holders = entries.flatMap(({ name }) => {
    const holder = holderByName(name);

    return holder
      ? [
          {
            path: join(dir, name),
            cpus: holder.cpus,
            memoryBytes: holder.memoryBytes,
            lock: holderLock(dir, holder.id),
          },
        ]
      : [];
  });

  const live = await Promise.all(
    holders.map(async ({ lock, ...holder }) => {
      if (await isListening(holder.path)) {
        return [holder];
      }

      if (await holdsLock(lock)) {
        return [holder];
      }

      await Deno.remove(holder.path).catch(() => {});
      await Deno.remove(lock).catch(() => {});

      return [];
    }),
  );

  return live.flat();
}

// A live holder refuses too while it is stopped or too busy to accept, so a holder that refuses
// is gone only once nobody holds its lock. Asked only of a holder that refused: the probe takes a
// moment, and up to its answer time when the lock is held. A holder of an Ace that kept no lock
// has only its socket to speak for it.
async function holdsLock(lock: string): Promise<boolean> {
  if ((await Deno.lstat(lock).catch(() => null)) === null) {
    return false;
  }

  return lockHeld(lock);
}
