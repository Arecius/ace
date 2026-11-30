import { operation, Rejection } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import type { BuildDependencies } from '@/stacks/operations/build.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { newRunCounters } from '@/tasks/lib/runState.ts';
import { addNotes, Run } from '@/tasks/operations/run.ts';
import type { UpInput } from '@/workspaces/operations/up.ts';

type RunStartupTasksInput = UpInput & { context: DerivedContext; completed: string[] };

/**
 * Workspaces.RunStartupTasks: runs the startup tasks in order after the stack starts.
 *
 * @returns Nothing; completed task names are added to the supplied list.
 * @error Those of Tasks.Run pass through with the task in `startupFailed`.
 */
export const RunStartupTasks = operation({ name: 'Workspaces.RunStartupTasks', process });

// Startup tasks run in order on every up, once the stack is up; the first failure stops the
// rest and is the error of `up`.
// `completed` is the list the report holds: it grows as the tasks finish.
async function process(input: RunStartupTasksInput): Promise<void> {
  const { context, completed } = input;
  const { compose, inspection, lastingDocker, cancel } = input;
  const { report } = currentTrace();
  const runs = newRunCounters();
  const { docker, notice = () => {}, signal } = input;
  const sharedBuilds: BuildDependencies = { docker, slotsDir: () => slotPoolDir(), notice, signal };

  for (const task of context.manifest.startup.tasks) {
    let refusal: Rejection | null = null;

    try {
      const { notes } = await Run.execute({
        compose,
        inspection,
        cleanupDocker: lastingDocker,
        builds: sharedBuilds,
        cancel,
        runs,
        context,
        task,
        forwarded: [],
      });

      addNotes(report, notes);
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      refusal = error;
      // The task's notes come first among its fields.
      addNotes(report, error.fields);
    }

    // The task's own report fields are about that task, not about this `up`.
    delete report.completed;
    delete report.halted;

    if (refusal) {
      throw new Rejection(refusal.errors, {
        fields: { ...heldFields(report, refusal.fields), startupFailed: task },
        details: refusal.details,
      });
    }

    completed.push(task);
  }
}

// The fields of a refusal as the report now holds them: the lists a task adds to keep what the
// earlier tasks put in them, and the keys deleted from the report stay out.
function heldFields(
  report: Record<string, unknown>,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.keys(fields)
      .filter((key) => key in report)
      .map((key) => [key, report[key]]),
  );
}
