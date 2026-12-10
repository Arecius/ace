import { operation, reject } from '@/core/operation.ts';
import type { SlotAmount } from '@/slots/pool.ts';
import { readHeld } from '@/slots/queries/held.ts';

type FetchHeldInput = { dir: string };

/**
 * Slots.FetchHeld: what all live holders of the pool hold now. It waits for no holder and not for
 * the pool's mutex.
 *
 * @returns The cpus and memory held.
 * @error `slot_pool_unusable`: the pool's folder cannot be read.
 */
export const FetchHeld = operation({
  name: 'Slots.FetchHeld',
  validate,
  process,
});

async function validate({ dir }: FetchHeldInput): Promise<SlotAmount> {
  const held = await readHeld(dir).catch(() => null);

  return held ?? reject('slot_pool_unusable');
}

function process(_input: FetchHeldInput, held: SlotAmount): SlotAmount {
  return held;
}
