import { join } from '@std/path';
import type { OperationResult } from '@/core/operation.ts';
import type { ProcessRunner } from '@/infrastructure/process.ts';
import { loadProject } from '@/projects/load.ts';
import { createPlanSetup } from '@/projects/operations/plan-setup.ts';
import { createSetup } from '@/projects/operations/setup.ts';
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
  const loaded = await resultOf(() => loadProject(join(project, 'ace.yaml')));

  if (!loaded.success) {
    return { result: loaded, report, events };
  }

  const result = await resultOf(() =>
    createPlanSetup({ trace: setupTrace }).execute({ project: loaded.data }),
  );

  return { result, report, events };
}

export async function setup(
  project: string,
  runner: ProcessRunner,
  signal = new AbortController().signal,
): Promise<Outcome> {
  const { report, events, trace: setupTrace } = trace();
  const loaded = await resultOf(() => loadProject(join(project, 'ace.yaml')));

  if (!loaded.success) {
    return { result: loaded, report, events };
  }

  const result = await resultOf(() =>
    createSetup({ trace: setupTrace, runner, signal }).execute({
      project: loaded.data,
    }),
  );

  return { result, report, events };
}
