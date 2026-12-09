import type { NoticeSink } from '@/core/notice.ts';
// The state one run of Tasks.Run shares with the modules that do its steps, and what all of them
// use: the clean-up deadline of a label, how a step ended and where the shards take their slots.
import { Rejection, type RejectionError } from '@/core/operation.ts';
import { currentTrace } from '@/core/trace.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import { slotPoolDir } from '@/slots/pool.ts';
import type { Compose } from '@/stacks/compose.ts';
import type { RunOwner } from '@/runs/operations/open.ts';
import type { BuildDependencies } from '@/stacks/operations/build.ts';
import type { TaskPlan } from '@/tasks/lib/plan.ts';

// Where the shards of a run take their slots and write their limits, and where Ace says what it
// does while they run (the count, a wait for slots).
export type ShardHost = {
  slotsDir: string;
  temporaryFolder: string;
  signal?: AbortSignal;
  notice: NoticeSink;
};

export type PlannedTask = TaskPlan['tasks'][number];

export type RunNotes = Record<string, unknown>;

export type Invocation = ComposeInvocation;

// Where a step runs: a Compose and the Docker inspection that looks at its containers.
export type Steps = { compose: Compose; inspection: DockerInspection };

export type StepOptions = {
  steps?: Steps;
  // Added to the task's own environment: a shard's ACE_SHARD and ACE_SHARDS.
  environment?: Record<string, string>;
  // The label value of the step's container, so ending it never ends another step's.
  operation?: string;
  linePrefix?: string;
  // Ends the step early, as a cancel does: the sharded run's task deadline.
  until?: AbortSignal;
};

// The clean-up deadline of each label, set the first time a label is looked at, and the bound a
// new one gets. Several runs of one command share the deadlines.
export type CleanupClock = { deadlines: Map<string, number>; timeoutMs: number };

export type RunState = {
  compose: Compose;
  cleanupDocker: Docker;
  cleanup: CleanupClock;
  builds?: BuildDependencies;
  // Kept as it was given: the host is resolved where it is used.
  shardHost?: ShardHost;
  // The label value of the run's containers: the invocation and the run's place among the runs
  // that share the counters, so the startup tasks of one `ace up` never find each other's
  // containers.
  operationId: string;
  // What the run did on the way, in the order it happened: the caller puts it in the report.
  notes: RunNotes;
  live: Steps;
  lasting: Steps;
  // The task the run was asked for, which every step's container carries as a label.
  task: string;
  // The promise, not its value: closing the run awaits the same one, rejected or not.
  owner: Promise<RunOwner> | undefined;
  // Step containers started so far, which tells apart the names of a run's steps.
  names: { next: number };
  // Runs started so far with these counters, which tells apart their labels.
  runs: { next: number };
};

// What several runs of one command share, created once by the caller and given to each run: the
// numbering of the step containers and of the runs, and the clean-up deadlines by label.
export type RunCounters = Pick<RunState, 'names' | 'runs'> & {
  cleanupDeadlines: Map<string, number>;
};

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
export async function reporting<T>(state: RunState, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Rejection) {
      Object.assign(state.notes, error.fields);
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

// How a step ended: null when it succeeded, its rejection when it was refused.
export type StepEnd = Rejection | null;

export const exitOf = (end: StepEnd): number | null => (end ? (end.details?.exitCode ?? null) : 0);

// The same rejection under other identifiers, keeping its fields and the tool's message.
export const renamed = (rejection: Rejection, errors: (string | RejectionError)[]) =>
  new Rejection(errors, { fields: rejection.fields, details: rejection.details });

// How a step ended.
export async function endOf(state: RunState, step: () => Promise<void>): Promise<StepEnd> {
  try {
    await reporting(state, step);

    return null;
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return error;
  }
}

function defaultShardHost(): ShardHost {
  return {
    slotsDir: slotPoolDir(),
    temporaryFolder: Deno.env.get('TMPDIR') || '/tmp',
    notice: () => {},
  };
}

// Resolved at each use: the default reads the slot pool's folder when it is made.
export const hostOf = (state: RunState): ShardHost => state.shardHost ?? defaultShardHost();
