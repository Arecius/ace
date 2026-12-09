import { resolve } from '@std/path';
import { printable } from '@/core/text.ts';
import type { OpsTask } from '@/deploys/lib/opsChecks.ts';
import { readHeader } from '@/deploys/queries/readHeader.ts';

// What a task says it does: its declared summary, or the first line of its script's help.
export async function summaryOf(folder: string, task: OpsTask): Promise<string | null> {
  if (task.script === undefined) {
    return task.summary === undefined ? null : printable(task.summary);
  }

  return (await readHeader(resolve(folder, task.script))).help?.summary ?? null;
}
