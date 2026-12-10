import { join } from '@std/path';
import { type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { runWithTrace } from '@/core/trace.ts';
import type { ProcessRunner } from '@/infrastructure/process/request.ts';
import { PlanSetup } from '@/projects/operations/planSetup.ts';
import { Setup } from '@/projects/operations/setup.ts';
import { Load } from '@/projects/operations/load.ts';
import { resultOf } from './result.ts';

// The setup that `ace up` runs before Compose, run on its own for the project in `project`:
// the result, the report it leaves (the completed inventory) and the events it emits.
type Outcome = {
  result: OperationResult<unknown>;
  report: Record<string, unknown>;
  events: Record<string, unknown>[];
};

function trace() {
  const report: Record<string, unknown> = {};
  const events: Record<string, unknown>[] = [];

  return {
    report,
    events,
    trace: {
      invocationId: crypto.randomUUID(),
      projectId: null,
      workspaceId: null,
      report,
      emit: (entry: Record<string, unknown>) => {
        events.push(entry);
      },
    },
  };
}

export async function planSetup(project: string): Promise<Outcome> {
  const { report, events, trace: setupTrace } = trace();
  const loaded = await resultOf(() => Load.execute({ manifestFile: join(project, 'ace.yaml') }));

  if (!loaded.success) {
    return { result: loaded, report, events };
  }

  const result = await resultOf(() =>
    runWithTrace(setupTrace, () => PlanSetup.execute({ project: loaded.data })),
  );

  return { result, report, events };
}

export async function setup(
  project: string,
  runner: ProcessRunner,
  signal = new AbortController().signal,
): Promise<Outcome> {
  const { report, events, trace: setupTrace } = trace();
  const loaded = await resultOf(() => Load.execute({ manifestFile: join(project, 'ace.yaml') }));

  if (!loaded.success) {
    return { result: loaded, report, events };
  }

  // As the command line does: a refusal's fields go to the report, and so does the inventory of
  // a setup that went through.
  const result = await attempt(setupTrace, () =>
    runWithTrace(setupTrace, () => Setup.execute({ runner, signal, project: loaded.data })),
  );

  if (result.success) {
    const { cloned, environmentFiles } = result.data;

    report.setup = { cloned, environmentFiles };
  }

  return { result, report, events };
}
