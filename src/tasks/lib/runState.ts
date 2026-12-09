// What one run of Tasks.Run does with its state: making it, the clean-up deadline of a label, the
// notes that go with what the run gives and how a step ended.
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { BuildDependencies } from '@/stacks/operations/build.ts';
import type {
  CleanupClock,
  RunCounters,
  RunNotes,
  RunState,
  ShardHost,
  StepEnd,
  Steps,
} from '@/tasks/runState.ts';

export function newRunCounters(): RunCounters {
  return {
    names: { next: 0 },
    runs: { next: 0 },
    cleanupDeadlines: new Map<string, number>(),
  };
}

export type RunStateInput = {
  compose: Compose;
  inspection: DockerInspection;
  cleanupDocker: Docker;
  cleanupTimeoutMs: number;
  teardownCompose?: Compose;
  teardownInspection?: DockerInspection;
  builds?: BuildDependencies;
  shardHost?: ShardHost;
};

// The state of one run, made from the dependencies it was given and the counters it shares.
export function newRunState(input: RunStateInput, counters: RunCounters, task: string): RunState {
  const {
    compose,
    inspection,
    cleanupDocker,
    cleanupTimeoutMs,
    teardownCompose,
    teardownInspection,
    builds,
    shardHost,
  } = input;

  const { names, runs, cleanupDeadlines } = counters;
  runs.next += 1;

  const live: Steps = { compose, inspection };

  const lasting: Steps = teardownCompose
    ? { compose: teardownCompose, inspection: teardownInspection ?? inspection }
    : live;

  return {
    compose,
    cleanupDocker,
    cleanup: { deadlines: cleanupDeadlines, timeoutMs: cleanupTimeoutMs },
    builds,
    shardHost,
    operationId: `${currentTrace().invocationId}-${runs.next}`,
    notes: {},
    task,
    owner: undefined,
    live,
    lasting,
    names,
    runs,
  };
}

export function cleanupDeadline(clock: CleanupClock, label: string): number {
  const deadline = clock.deadlines.get(label) ?? Date.now() + clock.timeoutMs;
  clock.deadlines.set(label, deadline);

  return deadline;
}

// What a rejection says beside its identifiers goes to the notes at once, not when the caller
// reads the rejection: closing the run's owner reads `cleanupComplete` from the notes, and the
// run goes on after a shard's step is refused.
export async function reporting<T>(notes: RunNotes, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Rejection) {
      Object.assign(notes, error.fields);
    }

    throw error;
  }
}

// The lists a run adds to, where an earlier run of the same report already added to them.
const growing = ['cleanupPending', 'removedContainers'];

// What belongs to one task: a key an earlier task set does not describe the task that follows it.
const ofOneTask = ['slotWaits', 'shards'];

// Adds a run's notes to what the report (or notes of earlier runs) holds: each key where it already
// is, and the lists a run adds to after what earlier runs put in them; the keys of one task
// (`slotWaits`, `shards`) an earlier run left are dropped when this one has none.
export function addNotes(target: Record<string, unknown>, notes: RunNotes): void {
  for (const key of ofOneTask) {
    if (!(key in notes)) {
      Reflect.deleteProperty(target, key);
    }
  }

  const added = Object.entries(notes).map(([key, value]) => {
    const earlier = target[key];

    return growing.includes(key) && Array.isArray(earlier) && Array.isArray(value)
      ? [key, [...earlier, ...value]]
      : [key, value];
  });

  Object.assign(target, Object.fromEntries(added));
}

// The run's notes go with what it gives: beside its data, as the first fields of its refusal and,
// on a defect, which has no fields to carry them, into the report.
export async function withNotes<T extends object>(
  state: RunState,
  run: () => Promise<T>,
): Promise<T & { notes: RunNotes }> {
  try {
    return { ...(await run()), notes: state.notes };
  } catch (error) {
    if (error instanceof Rejection) {
      throw new Rejection(error.errors, {
        fields: { ...state.notes, ...error.fields },
        details: error.details,
      });
    }

    addNotes(currentTrace().report, state.notes);

    throw error;
  }
}

export const exitOf = (end: StepEnd): number | null => (end ? (end.details?.exitCode ?? null) : 0);

// The same rejection under other identifiers, keeping its fields and the tool's message.
export const renamed = (rejection: Rejection, errors: (string | RejectionError)[]) =>
  new Rejection(errors, { fields: rejection.fields, details: rejection.details });

// How a step ended.
export async function endOf(notes: RunNotes, step: () => Promise<void>): Promise<StepEnd> {
  try {
    await reporting(notes, step);

    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error;
  }
}
