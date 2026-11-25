// What a run says about its shards and about the machine's slots, as notices: the numbers and
// names only. The words are in `src/cli/notices.ts`.
import type { Notice } from '@/core/notice.ts';
import type { ShardChoice } from '@/tasks/shards.ts';
import type { SlotAmount, SlotHolder } from '@/slots/pool.ts';

export function shardNotice(
  task: string,
  count: number,
  choice: ShardChoice,
  memoryBytes: number | null,
): Notice {
  const chosen: Record<string, number> =
    choice.by === 'auto'
      ? {
          capacityCpus: choice.capacity.cpus,
          capacityMemoryBytes: choice.capacity.memoryBytes,
          heldCpus: choice.held.cpus,
          heldMemoryBytes: choice.held.memoryBytes,
        }
      : {};

  return { id: 'shard_run_started', task, shards: count, by: choice.by, memoryBytes, ...chosen };
}

// Who holds slots, one entry per holder in the order they answered; the lists run in step.
export function waitNotice(
  label: string,
  held: SlotAmount,
  holders: SlotHolder[],
  capacity: SlotAmount,
  budgetsMemory: boolean,
): Notice {
  return {
    id: 'slot_waiting',
    label,
    heldCpus: held.cpus,
    heldMemoryBytes: held.memoryBytes,
    capacityCpus: capacity.cpus,
    capacityMemoryBytes: budgetsMemory ? capacity.memoryBytes : null,
    holderStacks: holders.map(({ owner }) => owner?.stack ?? null),
    holderTasks: holders.map(({ owner }) => owner?.task ?? null),
    holderShards: holders.map(({ owner }) => owner?.shard ?? null),
    holderPids: holders.map(({ pid }) => pid),
  };
}
