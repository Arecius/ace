// The lines Ace says while it works, as a person reads them. A domain hands over a notice (an
// identifier and named parameters, `src/core/notice.ts`); the words are all here.
import type { Notice } from '@/core/notice.ts';
import type { SlotAmount, SlotHolder } from '@/slots/pool.ts';
import type { ShardChoice } from '@/tasks/shards.ts';
import { fillTemplate } from '@/cli/output.ts';

export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

// Bytes the way ace.yaml writes them: `512m`, `1.5g`.
export function formatBytes(bytes: number): string {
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

const numbers = (value: unknown) => value as number;

// A notice whose line depends on its numbers: the entry is the function that writes it.
type Line = string | ((notice: Notice) => string);

// What a person reads for each identifier. `{notice.<parameter>}` is filled from the notice's
// parameter of that name; a line under `<id>:<reason>` goes with that `reason` of the notice.
export const notices: Record<string, Line> = {
  'volume_starts_empty:no_workspace':
    'Volume {notice.key} starts empty: there is no workspace {notice.from} to seed it from',
  'volume_starts_empty:no_volume':
    'Volume {notice.key} starts empty: workspace {notice.from} has no such volume yet',
  volume_snapshot_started:
    'Snapshotting volume {notice.key} of workspace {notice.from} for overlays (full copy, once)',
  volume_snapshot_reused:
    'Reusing the snapshot of volume {notice.key} of workspace {notice.from} made for an earlier workspace',
  volume_seeding: 'Seeding volume {notice.key} from workspace {notice.from} ({notice.strategy})',

  build_maintenance_setting_invalid:
    '[build] {notice.variable} must be a finite number of hours at least zero; {notice.label} prune skipped',
  build_cache_prune_skipped: '[build] cache prune skipped: slot folder unavailable',
  build_cache_pruning: '[build] cache prune: removing BuildKit entries unused for {notice.hours}h',
  build_cache_prune_unfinished: '[build] cache prune did not finish successfully; build continues',
  build_cache_prune_failed: '[build] cache prune failed; build continues',
  build_image_prune_skipped: '[build] image prune skipped: slot folder unavailable',
  build_image_churn:
    '[build] {notice.count} images of {notice.service} in the last {notice.hours}h: it changes with the files its build copies. Mounting them instead of copying them avoids an image per edit',
  build_images_removed: (notice) =>
    `[build] removed ${notice.count} build${notice.count === 1 ? '' : 's'} unused for ${notice.hours}h`,
  build_image_prune_unfinished: '[build] image prune did not finish; the next build goes on',
  build_image_prune_failed: '[build] image prune failed; build continues',
  build_slot_waiting:
    '[build] waiting for a machine slot: {notice.held} of {notice.capacity} CPUs held by other runs',
  build_image_reused:
    '[build] reused the {notice.service} image from an identical build (saved about {notice.saved}s)',
  build_identical_waiting: (notice) =>
    `[build] waiting for an identical build${notice.stack === null ? '' : ` by ${notice.stack}`} to finish`,
  build_image_rebuilt_same:
    '[build] the {notice.service} image was built again and came out the same: a file its build does not use changed. A .dockerignore that lets through only what the Dockerfile copies avoids this build',
  build_finished: '[build] built {notice.services} in {notice.seconds}s',

  deploy_tag_pushing:
    'Pushing the deploy tag {notice.tag} to origin; approve the SSH key if your agent asks.',

  shard_run_started: (notice) => {
    const by = notice.by as ShardChoice['by'];

    const choice: ShardChoice =
      by === 'auto'
        ? {
            by,
            capacity: {
              cpus: numbers(notice.capacityCpus),
              memoryBytes: numbers(notice.capacityMemoryBytes),
            },
            held: { cpus: numbers(notice.heldCpus), memoryBytes: numbers(notice.heldMemoryBytes) },
          }
        : { by };

    return shardHeader(
      String(notice.task),
      numbers(notice.shards),
      choice,
      notice.memoryBytes as number | null,
    );
  },
  slot_waiting: (notice) => {
    const stacks = notice.holderStacks as (string | null)[];
    const tasks = notice.holderTasks as string[];
    const shards = notice.holderShards as (number | null)[];
    const pids = notice.holderPids as (number | null)[];

    const holders: SlotHolder[] = stacks.map((stack, index) => ({
      cpus: 0,
      memoryBytes: 0,
      pid: pids[index],
      owner:
        stack === null
          ? null
          : {
              stack,
              task: tasks[index],
              ...(shards[index] === null ? {} : { shard: shards[index] as number }),
            },
    }));

    const budgetsMemory = notice.capacityMemoryBytes !== null;

    return `[${notice.label}] ${describeWait(
      { cpus: numbers(notice.heldCpus), memoryBytes: numbers(notice.heldMemoryBytes) },
      holders,
      { cpus: numbers(notice.capacityCpus), memoryBytes: numbers(notice.capacityMemoryBytes) },
      budgetsMemory,
    )}`;
  },
  slot_acquired: '[{notice.task}] got a machine slot after {notice.seconds}s',
};

export function renderNotice(notice: Notice): string {
  const line = notices[`${notice.id}:${notice.reason}`] ?? notices[notice.id];

  // A guard test keeps every identifier the code emits in the dictionary.
  if (line === undefined) {
    return notice.id;
  }

  return typeof line === 'function' ? line(notice) : fillTemplate(line, 'notice', notice);
}
