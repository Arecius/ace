// A step that declares cpus takes them from the machine's slot pool before it runs.
import { reject, Rejection } from '@/core/operation.ts';
import { engineCapacity } from '@/infrastructure/docker.ts';
import { acquireSlots, hostCapacity, type SlotLease } from '@/slots/pool.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { hostOf, type PlannedTask, type RunState } from '@/tasks/lib/run-state.ts';
import { describeWait } from '@/tasks/lib/slot-notices.ts';

// A step that declares cpus holds them from the machine's pool while it runs, waiting first while
// other runs hold too much; its timeout starts once it holds them.
export async function holdSlots(
  state: RunState,
  context: DerivedContext,
  task: PlannedTask,
  waits: boolean,
): Promise<{ waitedMs: number; release: () => Promise<void> }> {
  const definition = context.manifest.tasks[task.id];
  const cpus = definition.cpus!;
  const memoryBytes = definition.memoryBytes ?? null;
  const host = hostOf(state);
  const capacity = hostCapacity(await engineCapacity(state.cleanupDocker));
  const started = performance.now();
  let lease: SlotLease;

  try {
    lease = await acquireSlots(host.slotsDir, {
      cpus,
      ...(memoryBytes === null ? {} : { memoryBytes }),
      capacity: {
        cpus: capacity.cpus,
        ...(memoryBytes === null ? {} : { memoryBytes: capacity.memoryBytes }),
      },
      signal: host.signal,
      owner: { stack: context.composeProject, task: task.id },
      wait: waits,
      onWait: (others, holders) =>
        host.notice(
          `[${task.id}] ${describeWait(others, holders, capacity, memoryBytes !== null)}`,
        ),
    });
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'slot_wait_cancelled')) {
      return reject('operation_cancelled');
    }

    throw error;
  }

  const waitedMs = Math.round(performance.now() - started);

  if (lease.waitedMs) {
    host.notice(`[${task.id}] got a machine slot after ${Math.round(waitedMs / 1000)}s`);
  }

  return { waitedMs: lease.waitedMs ? waitedMs : 0, release: lease.release };
}
