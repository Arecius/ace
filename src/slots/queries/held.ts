import { fromUnits, sumAmounts } from '@/slots/lib/units.ts';
import type { SlotAmount } from '@/slots/pool.ts';
import { liveHolders } from '@/slots/queries/liveHolders.ts';

// What all live holders hold now. It never waits for a holder or for the pool mutex.
export async function readHeld(dir: string): Promise<SlotAmount> {
  return fromUnits(sumAmounts(await liveHolders(dir)));
}
