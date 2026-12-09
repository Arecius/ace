import { Rejection } from '@/core/operation.ts';
import { chooseShards } from '@/tasks/lib/chooseShards.ts';
import type { PlannedTask } from '@/tasks/lib/runState.ts';
import type { ShardRun } from '@/tasks/shards.ts';

// A dependsOn task failed before any shard started: the run still fails as a shard run, and says
// how many shards it would have run when that was known without asking the engine.
export function notStarted(
  task: PlannedTask,
  dependency: string,
  flag: number | undefined,
  forwarded: string[],
  failure: Rejection,
): never {
  const parallel = task.parallel!;
  const none = { cpus: 0, memoryBytes: 0 };

  const known =
    flag !== undefined || forwarded.length || parallel.shards !== 'auto'
      ? chooseShards({ parallel, flag, forwarded, capacity: none, held: none })
      : null;

  const run: ShardRun = {
    task: task.id,
    count: known?.count ?? null,
    choice: known?.choice ?? null,
    cpus: parallel.cpus,
    memoryBytes: parallel.memoryBytes,
    durationMs: 0,
    results: [],
    notStarted: { reason: 'dependency_failed', task: dependency },
  };

  throw new Rejection(['task_shard_failed', ...failure.errors], {
    fields: { ...failure.fields, shards: run },
    details: failure.details,
  });
}
