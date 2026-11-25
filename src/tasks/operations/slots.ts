import { fail, succeed } from '@/core/operation.ts';
import { onSystemError } from '@/core/system-error.ts';
import { type Docker, engineCapacity } from '@/infrastructure/docker.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import { hostCapacity, readHolders, type SlotAmount, type SlotHolder } from '@/tasks/slot-pool.ts';

export type SlotsOutput = {
  // The pool every Ace run of the user shares; null when Docker could not say its cpus.
  capacity: SlotAmount | null;
  held: SlotAmount;
  holders: SlotHolder[];
};

// `ace slots`: what the machine's pool holds now and who holds it. It reads, and waits for nothing.
export function createSlots({
  docker,
  slotsDir,
  trace,
}: {
  docker: Docker;
  slotsDir: () => string;
  trace: Trace;
}) {
  return operation<void, SlotsOutput>('Slots.List', trace, async () => {
    const engine = await engineCapacity(docker);
    const pool = engine.success ? hostCapacity(engine.data) : null;

    if (pool && !pool.success) {
      return pool;
    }

    let dir: string;

    try {
      dir = slotsDir();
    } catch (error) {
      return onSystemError(fail('slot_pool_unusable'))(error);
    }

    const holders = await readHolders(dir).catch(onSystemError(null));

    if (!holders) {
      return fail('slot_pool_unusable');
    }

    const held = holders.reduce<SlotAmount>(
      (sum, holder) => ({
        cpus: sum.cpus + holder.cpus,
        memoryBytes: sum.memoryBytes + holder.memoryBytes,
      }),
      { cpus: 0, memoryBytes: 0 },
    );

    return succeed<SlotsOutput>({ capacity: pool?.data ?? null, held, holders });
  });
}
