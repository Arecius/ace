import type { Parallel } from '@/projects/schemas.ts';
import type { SlotAmount } from '@/slots/pool.ts';
import type { ShardChoice } from '@/tasks/shards.ts';

// How many shards a run takes: the --shards flag, one when arguments were given after `--`, the
// count in ace.yaml, or with `auto` as many as fit in what the engine has and other runs hold.
// Cpus are compared in thousandths, as the slot pool counts them, so half cpus add up exactly.
const cpuUnits = (cpus: number) => Math.round(cpus * 1000);

export function chooseShards({
  parallel,
  flag,
  forwarded,
  capacity,
  held,
}: {
  parallel: Parallel;
  flag?: number;
  forwarded: string[];
  capacity: SlotAmount;
  held: SlotAmount;
}): { count: number; choice: ShardChoice } {
  if (flag !== undefined) {
    return { count: flag, choice: { by: 'flag' } };
  }

  if (forwarded.length) {
    return { count: 1, choice: { by: 'arguments' } };
  }

  if (parallel.shards !== 'auto') {
    return { count: parallel.shards, choice: { by: 'fixed' } };
  }

  const fits = [
    Math.floor((cpuUnits(capacity.cpus) - cpuUnits(held.cpus)) / cpuUnits(parallel.cpus)),
    ...(parallel.memoryBytes === null
      ? []
      : [Math.floor((capacity.memoryBytes - held.memoryBytes) / parallel.memoryBytes)]),
  ];

  return {
    count: Math.max(1, Math.min(parallel.max, ...fits)),
    choice: { by: 'auto', capacity, held },
  };
}
