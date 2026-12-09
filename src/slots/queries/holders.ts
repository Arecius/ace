import { fromUnits } from '@/slots/lib/units.ts';
import type { SlotHolder } from '@/slots/pool.ts';
import { liveHolders } from '@/slots/queries/liveHolders.ts';
import { askOwner } from '@/slots/queries/owner.ts';

// The live holders and who each is. Like readHeld, it never waits for the pool mutex.
export async function readHolders(dir: string): Promise<SlotHolder[]> {
  const holders = await liveHolders(dir);

  return Promise.all(
    holders.map(async ({ path, ...units }) => ({
      ...fromUnits(units),
      ...(await askOwner(path)),
    })),
  );
}
