import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { FetchEngineCapacity } from '@/docker/operations/fetchEngineCapacity.ts';
import { hostCapacity } from '@/slots/lib/hostCapacity.ts';
import type { SlotAmount } from '@/slots/pool.ts';

type FetchCapacityInput = { docker: Docker };

/**
 * Slots.FetchCapacity: what the machine's pool lets Ace's runs hold at once: ACE_HOST_CPUS, else
 * three quarters of the engine's cpus, whole and at least one; memory is the engine's.
 *
 * @returns The pool's capacity.
 * @error `host_cpus_invalid`: ACE_HOST_CPUS is not a number of cpus above zero.
 * @error What Docker refuses when asked for its cpus and memory passes through.
 */
export const FetchCapacity = operation({
  name: 'Slots.FetchCapacity',
  validate,
  process,
});

async function validate({ docker }: FetchCapacityInput): Promise<SlotAmount> {
  return hostCapacity(await FetchEngineCapacity.execute({ docker }));
}

function process(_input: FetchCapacityInput, capacity: SlotAmount): SlotAmount {
  return capacity;
}
