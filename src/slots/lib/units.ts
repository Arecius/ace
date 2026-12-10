import type { SlotAmount } from '@/slots/pool.ts';

const cpuUnit = 1000;

// Cpus in thousandths, so half a cpu adds up exactly; memory in whole bytes.
export const toUnits = ({ cpus, memoryBytes }: SlotAmount): SlotAmount => ({
  cpus: Math.round(cpus * cpuUnit),
  memoryBytes: Math.round(memoryBytes),
});

export const fromUnits = ({ cpus, memoryBytes }: SlotAmount): SlotAmount => ({
  cpus: cpus / cpuUnit,
  memoryBytes,
});

export function sumAmounts(amounts: SlotAmount[]): SlotAmount {
  return amounts.reduce<SlotAmount>(
    (sum, amount) => ({
      cpus: sum.cpus + amount.cpus,
      memoryBytes: sum.memoryBytes + amount.memoryBytes,
    }),
    { cpus: 0, memoryBytes: 0 },
  );
}

export const sameAmount = (a: SlotAmount, b: SlotAmount): boolean =>
  a.cpus === b.cpus && a.memoryBytes === b.memoryBytes;

export function fits(
  held: SlotAmount,
  wanted: SlotAmount,
  limit: SlotAmount,
  budgetsMemory: boolean,
): boolean {
  return (
    held.cpus + wanted.cpus <= limit.cpus &&
    (!budgetsMemory || held.memoryBytes + wanted.memoryBytes <= limit.memoryBytes)
  );
}
