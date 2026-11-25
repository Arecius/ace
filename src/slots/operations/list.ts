import { operation, reject, attempt } from '@/core/operation.ts';
import { isSystemError, onSystemError } from '@/core/system-error.ts';
import type { Trace } from '@/core/trace.ts';
import { type Docker, engineCapacity } from '@/infrastructure/docker.ts';
import { hostCapacity, readHolders, type SlotAmount, type SlotHolder } from '@/slots/pool.ts';

export type SlotsOutput = {
  // The pool every Ace run of the user shares; null when Docker could not say its cpus.
  capacity: SlotAmount | null;
  held: SlotAmount;
  holders: SlotHolder[];
};

/**
 * Slots.List: what the machine's pool holds now and who holds it. It reads, and waits for nothing.
 *
 * @returns The pool's capacity, what is held and each holder.
 * @error `host_cpus_invalid`: ACE_HOST_CPUS is not a number of cpus above zero.
 * @error `slot_pool_unusable`: the pool's folder cannot be found or read.
 */
export function createSlots({
  docker,
  slotsDir,
  trace,
}: {
  docker: Docker;
  slotsDir: () => string;
  trace: Trace;
}) {
  return operation({
    name: 'Slots.List',
    trace,
    validate,

    process(_input: void, { capacity, holders }): SlotsOutput {
      const held = holders.reduce<SlotAmount>(
        (sum, holder) => ({
          cpus: sum.cpus + holder.cpus,
          memoryBytes: sum.memoryBytes + holder.memoryBytes,
        }),
        { cpus: 0, memoryBytes: 0 },
      );

      return { capacity, held, holders };
    },
  });

  async function validate() {
    const engine = await attempt(null, () => engineCapacity(docker));
    const capacity = engine.success ? hostCapacity(engine.data) : null;
    const holders = await readHolders(poolFolder()).catch(onSystemError(null));

    return { capacity, holders: holders ?? reject('slot_pool_unusable') };
  }

  function poolFolder(): string {
    try {
      return slotsDir();
    } catch (error) {
      if (!isSystemError(error)) {
        throw error;
      }

      return reject('slot_pool_unusable');
    }
  }
}
