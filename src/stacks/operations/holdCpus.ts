import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import { FetchCapacity } from '@/slots/operations/fetchCapacity.ts';
import type { SlotAmount, SlotOwner } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { slotsFolder } from '@/stacks/queries/slotsFolder.ts';

type HoldCpusInput = {
  docker: Docker;
  // The slot pool's folder; without it, the machine's.
  slotsDir?: () => string;
  notice: NoticeSink;
  signal?: AbortSignal;
  context: DerivedContext;
  // The services about to be built; each wants its `buildCpus`, 2 when it has none.
  services: string[];
  owner: SlotOwner;
  // false takes the cpus at once, over the pool's capacity if need be.
  wait: boolean;
};

// What Docker rejects with when it cannot say its cpus and memory: the pool is then not sized.
const engineUnknown = new Set([
  'docker_info_failed',
  'docker_output_invalid',
  'permission_denied',
  'permission_required',
  'process_unavailable',
  'operation_timeout',
  'operation_cancelled',
]);

/**
 * Stacks.HoldCpus: holds the cpus a build wants from the machine's pool, waiting for them to be
 * free. A pool Docker cannot size is not waited for.
 *
 * @returns What releases the cpus; hold it until the build is done.
 * @error `operation_cancelled`: the run was cancelled while it waited.
 * @error `host_cpus_invalid`: ACE_HOST_CPUS is not a number of cpus above zero.
 * @error What the slot pool refuses.
 */
export const HoldCpus = operation({
  name: 'Stacks.HoldCpus',
  process,
});

async function process(request: HoldCpusInput): Promise<() => Promise<void>> {
  const { docker, slotsDir, notice, signal, context, services, owner, wait } = request;
  const pool = await capacityIfKnown(docker);

  if (!pool) {
    return async () => {};
  }

  const wanted = wantedCpus(context, services);

  try {
    const lease = await Acquire.execute({
      dir: await slotsFolder(slotsDir),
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

// The pool's capacity; null when Docker refuses to say its own. A bad ACE_HOST_CPUS still rejects.
async function capacityIfKnown(docker: Docker): Promise<SlotAmount | null> {
  try {
    return await FetchCapacity.execute({ docker });
  } catch (error) {
    if (error instanceof Rejection && error.errors.every(({ id }) => engineUnknown.has(id))) {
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
