import { assertEquals } from '@std/assert';
import { CreateRunCounters } from '@/tasks/operations/createRunCounters.ts';

Deno.test(
  'Tasks.CreateRunCounters starts each command with its own counters and deadlines',
  async () => {
    const first = await CreateRunCounters.execute();
    first.names.next += 1;
    first.runs.next += 1;
    first.cleanupDeadlines.set('first-command', 1000);

    assertEquals(await CreateRunCounters.execute(), {
      names: { next: 0 },
      runs: { next: 0 },
      cleanupDeadlines: new Map(),
    });
  },
);
