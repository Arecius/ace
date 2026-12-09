import { join } from '@std/path';
import { isListening } from '@/infrastructure/localSockets.ts';
import { heldByName } from '@/slots/lib/holderNames.ts';
import type { SlotAmount } from '@/slots/pool.ts';

export type LiveHolder = SlotAmount & { path: string };

// The holders whose process still listens, in units; the files of the others are removed.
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
    const held = heldByName(name);

    return held ? [{ path: join(dir, name), ...held }] : [];
  });

  const live = await Promise.all(
    holders.map(async (holder) => {
      if (await isListening(holder.path)) {
        return [holder];
      }

      await Deno.remove(holder.path).catch(() => {});

      return [];
    }),
  );

  return live.flat();
}
