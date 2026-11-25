// The lines a run says about its shards and about the machine's slots: the shard header, who
// holds slots and what a step waits for.
import type { ShardChoice } from '@/tasks/shards.ts';
import type { SlotAmount, SlotHolder } from '@/slots/pool.ts';

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Bytes the way ace.yaml writes them: `512m`, `1.5g`.
function formatBytes(bytes: number): string {
  const [unit, size] = (
    [
      ['g', 1024 ** 3],
      ['m', 1024 ** 2],
      ['k', 1024],
    ] as const
  ).find(([, value]) => bytes >= value) ?? ['', 1];

  return `${Math.round((bytes / size) * 10) / 10}${unit}`;
}

const formatCpus = (cpus: number) => String(Math.round(cpus * 1000) / 1000);

// `test  6 shards (auto: 8 CPUs, 2 held by other runs)`; memory is named when the shards budget it.
export function shardHeader(
  task: string,
  count: number,
  choice: ShardChoice,
  memoryBytes: number | null,
): string {
  const reasons: Record<ShardChoice['by'], () => string> = {
    flag: () => `--shards ${count}`,
    arguments: () => 'arguments after --',
    fixed: () => 'set in ace.yaml',
    auto: () => {
      const { capacity, held } = choice as Extract<ShardChoice, { by: 'auto' }>;

      return [
        `auto: ${formatCpus(capacity.cpus)} CPUs`,
        held.cpus ? `, ${formatCpus(held.cpus)} held by other runs` : '',
        memoryBytes === null ? '' : `; ${formatBytes(capacity.memoryBytes)} memory`,
        memoryBytes !== null && held.memoryBytes
          ? `, ${formatBytes(held.memoryBytes)} held by other runs`
          : '',
      ].join('');
    },
  };

  return `${task}  ${plural(count, 'shard')} (${reasons[choice.by]()})`;
}

// `shop-review/test (4 shards)`: who holds slots, one entry per run, in the order they answered.
export function describeHolders(holders: SlotHolder[]): string {
  const runs = new Map<string, number>();

  for (const { owner, pid } of holders) {
    const name = owner
      ? `${owner.stack}/${owner.task}`
      : `a run${pid === null ? '' : ` (pid ${pid})`}`;

    const key = owner ? `${name}\0${pid}` : `${name}\0${runs.size}`;

    runs.set(key, (runs.get(key) ?? 0) + (owner?.shard === undefined ? 0 : 1));
  }

  return [...runs]
    .map(([key, shards]) => {
      const name = key.split('\0')[0];

      return shards ? `${name} (${plural(shards, 'shard')})` : name;
    })
    .join(', ');
}

export function describeWait(
  held: SlotAmount,
  holders: SlotHolder[],
  capacity: SlotAmount,
  budgetsMemory: boolean,
): string {
  const named = describeHolders(holders) || 'other runs';

  return `waiting for a machine slot: ${describeHeld(
    held,
    capacity,
    budgetsMemory,
  )} held by ${named}`;
}

// `8 of 8 CPUs`, with memory when the request budgets it.
function describeHeld(held: SlotAmount, capacity: SlotAmount, budgetsMemory: boolean): string {
  const cpus = `${formatCpus(held.cpus)} of ${formatCpus(capacity.cpus)} CPUs`;

  const memory = budgetsMemory
    ? ` and ${formatBytes(held.memoryBytes)} of ${formatBytes(capacity.memoryBytes)} memory`
    : '';

  return `${cpus}${memory}`;
}
