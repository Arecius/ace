import type { RejectionError } from '@/core/operation.ts';
import type { Parallel } from '@/projects/schemas.ts';
import type { SlotAmount } from '@/slots/pool.ts';

// How the shard count of a run was chosen: the --shards flag, arguments after `--` (one shard runs
// exactly what was asked), the count in ace.yaml, or `auto` from what the engine has and what other
// runs hold at the start.
export type ShardChoice =
  | { by: 'flag' | 'arguments' | 'fixed' }
  | { by: 'auto'; capacity: SlotAmount; held: SlotAmount };

export type ShardOutcome =
  | 'ok'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'setup_failed'
  | 'teardown_failed';

export type ShardResult = {
  shard: number;
  result: ShardOutcome;
  // The exit code of the step that decided the result, null when it did not exit by itself.
  exitCode: number | null;
  durationMs: number;
  slotWaitMs: number;
  errors: RejectionError[];
};

// What a sharded run did, for --json and the summary. Nothing of it is kept after the run.
export type ShardRun = {
  task: string;
  // null when no shard started and `auto` was never asked what fits.
  count: number | null;
  choice: ShardChoice | null;
  cpus: number;
  memoryBytes: number | null;
  durationMs: number;
  results: ShardResult[];
  // Why no shard started: a dependsOn task failed first.
  notStarted?: { reason: 'dependency_failed'; task: string };
};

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
