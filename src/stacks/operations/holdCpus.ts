import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';
import {
  type EngineCapacity,
  FetchEngineCapacity,
} from '@/docker/operations/fetchEngineCapacity.ts';
import { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import type { SlotOwner } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type HoldCpusInput = {
  docker: Docker;
  slotsDir: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
  context: DerivedContext;
  // The services about to be built; each wants its `buildCpus`, 2 when it has none.
  services: string[];
  owner: SlotOwner;
  // false takes the cpus at once, over the pool's capacity if need be.
  wait: boolean;
};

/**
 * Stacks.HoldCpus: holds the cpus a build wants from the machine's pool, waiting for them to be
 * free. A pool Docker cannot size is not waited for.
 *
 * @returns What releases the cpus; hold it until the build is done.
 * @error `operation_cancelled`: the run was cancelled while it waited.
 * @error What the slot pool refuses.
 */
export const HoldCpus = operation({
  name: 'Stacks.HoldCpus',
  process,
});

async function process(request: HoldCpusInput): Promise<() => Promise<void>> {
  const { docker, slotsDir, notice, signal, context, services, owner, wait } = request;
  const engine = await engineCapacityIfKnown(docker);

  if (!engine) {
    return async () => {};
  }

  const pool = hostCapacity(engine);

  const wanted = wantedCpus(context, services);

  try {
    const lease = await Acquire.execute({
      dir: slotsDir(),
      cpus: Math.min(wanted, pool.cpus),
      capacity: { cpus: pool.cpus },
      ...(signal ? { signal } : {}),
      owner,
      wait,
      onWait: (held) => notice({ id: 'build_slot_waiting', held: held.cpus, capacity: pool.cpus }),
    });

    return lease.release;
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'slot_wait_cancelled')) {
      return reject('operation_cancelled');
    }

    throw error;
  }
}

// The engine's capacity; null when Docker refuses to say.
async function engineCapacityIfKnown(docker: Docker): Promise<EngineCapacity | null> {
  try {
    return await FetchEngineCapacity.execute({ docker });
  } catch (error) {
    if (error instanceof Rejection) {
      return null;
    }

    throw error;
  }
}

function wantedCpus(context: DerivedContext, services: string[]): number {
  return services.reduce(
    (sum, service) => sum + (context.manifest.services[service]?.buildCpus ?? 2),
    0,
  );
}
