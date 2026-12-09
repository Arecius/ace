// The state one run of Tasks.Run keeps while it runs, and what its steps share: where the shards
// take their slots, where a step runs, the clean-up deadline of a label and how a step ended.
import type { NoticeSink } from '@/core/notice.ts';
import type { Rejection } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { RunOwner } from '@/runs/operations/open.ts';
import type { Compose } from '@/stacks/compose.ts';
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

// How a step ended: null when it succeeded, its rejection when it was refused.
export type StepEnd = Rejection | null;
