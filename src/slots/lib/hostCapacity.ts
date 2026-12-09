import { reject } from '@/core/operation.ts';
import type { SlotAmount, SlotPoolEnv } from '@/slots/pool.ts';

// The share of the engine's cpus Ace's runs may hold at once, so the services beside them (their
// databases, the desktop, the engine itself) keep room.
const defaultHostShare = 0.75;

// ACE_HOST_CPUS, else three quarters of the engine's cpus, whole and at least one.
export function hostCapacity(engine: SlotAmount, env: SlotPoolEnv = Deno.env): SlotAmount {
  const given = env.get('ACE_HOST_CPUS');

  if (given === undefined || given.trim() === '') {
    const cpus = Math.max(1, Math.floor(engine.cpus * defaultHostShare));

    return { cpus, memoryBytes: engine.memoryBytes };
  }

  const cpus = Number(given);

  return Number.isFinite(cpus) && cpus > 0
    ? { cpus, memoryBytes: engine.memoryBytes }
    : reject('host_cpus_invalid');
}
