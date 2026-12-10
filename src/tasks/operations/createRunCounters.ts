import { operation } from '@/core/operation.ts';
import { newRunCounters } from '@/tasks/lib/runState.ts';
import type { RunCounters } from '@/tasks/runState.ts';

/**
 * Tasks.CreateRunCounters: initializes the state shared by several task runs of one command.
 *
 * @returns Fresh step and run counters and an empty map of cleanup deadlines.
 */
export const CreateRunCounters = operation<void, RunCounters>({
  name: 'Tasks.CreateRunCounters',
  process() {
    return newRunCounters();
  },
});
