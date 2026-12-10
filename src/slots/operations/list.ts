import { operation, reject, Rejection } from '@/core/operation.ts';
import { isSystemError, onSystemError } from '@/core/systemError.ts';
import type { Docker } from '@/docker/docker.ts';
import { FetchEngineCapacity } from '@/docker/operations/fetchEngineCapacity.ts';
import { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import type { SlotAmount, SlotHolder } from '@/slots/pool.ts';
import { readHolders } from '@/slots/queries/holders.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

export type SlotsInput = {
  docker: Docker;
  // The pool's folder; without it, the machine's.
  slotsDir?: () => string;
};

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
export const List = operation({
  name: 'Slots.List',
  validate,

  process,
});

async function validate({ docker, slotsDir }: SlotsInput) {
  const engine = await sizeOfEngine(docker);
  const capacity = engine ? hostCapacity(engine) : null;
  const holders = await readHolders(poolFolder(slotsDir)).catch(onSystemError(null));

  return { capacity, holders: holders ?? reject('slot_pool_unusable') };
}

function process(
  _input: SlotsInput,
  { capacity, holders }: Awaited<ReturnType<typeof validate>>,
): SlotsOutput {
  const held = holders.reduce<SlotAmount>(
    (sum, holder) => ({
      cpus: sum.cpus + holder.cpus,
      memoryBytes: sum.memoryBytes + holder.memoryBytes,
    }),
    { cpus: 0, memoryBytes: 0 },
  );

  return { capacity, held, holders };
}

// Docker's refusal to say its cpus is not a refusal of the listing: the pool then has no capacity.
async function sizeOfEngine(docker: Docker): Promise<SlotAmount | null> {
  try {
    return await FetchEngineCapacity.execute({ docker });
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return null;
  }
}

function poolFolder(slotsDir: () => string = slotPoolDir): string {
  try {
    return slotsDir();
  } catch (error) {
    if (!isSystemError(error)) {
      throw error;
    }

    return reject('slot_pool_unusable');
  }
}
