import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Compose } from '@/stacks/compose.ts';
import { type Docker, type DockerInspection } from '@/infrastructure/docker.ts';
import { removeStandins } from '@/stacks/standins.ts';
import { planTask } from '@/tasks/plan.ts';
import { type ShardRun } from '@/tasks/shards.ts';
import { claimDeadlineMs } from '@/tasks/lib/name-claim.ts';
import { sweep } from '@/tasks/lib/owned-containers.ts';
import { notStarted, runShards } from '@/tasks/lib/shard-run.ts';
import { runTask } from '@/tasks/lib/step.ts';
import { startPrerequisites } from '@/tasks/lib/prerequisites.ts';
import { holdSlots } from '@/tasks/lib/slot-hold.ts';
import { shardHeader } from '@/tasks/lib/slot-notices.ts';
import { openRunOwner, recoverTaskRuns, withRunAdmission } from '@/stacks/run-owner.ts';
import { requiresTerminal } from '@/tasks/validation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { BuildResult, SharedBuilds } from '@/stacks/shared-builds.ts';
import {
  addNotes,
  createRunShared,
  createRunState,
  endOf,
  renamed,
  reporting,
  type RunNotes,
  type ShardHost,
  type StepEnd,
  withNotes,
} from '@/tasks/lib/run-state.ts';

export { addNotes, shardHeader };

export type { RunNotes, ShardHost };

type RunInput = {
  context: DerivedContext;
  task: string;
  forwarded: string[];
  // The caller shares a JSON channel with the child, which a terminal task cannot do.
  json?: boolean;
  // `--shards N`: how many shards a task with a parallel block runs, whatever ace.yaml says.
  shards?: number;
  // false (`--no-wait`, ACE_NO_WAIT) takes the machine's slots at once, even over its capacity.
  wait?: boolean;
};

export type RunOutput = {
  task: string;
  completed: string[];
  // How the shards of a task with a parallel block went.
  shards?: ShardRun;
  // How long each step that declares cpus waited for the machine's slots.
  slotWaits?: SlotWait[];
  // Each image the run needed: reused from an identical build or built now.
  builds?: BuildResult[];
  // What the run did on the way, in the order it happened, for the caller's report: the task, the
  // order, the tasks completed and halted, whether the cleanup completed and, when they apply, the
  // pending cleanup, the containers removed, the shards, the slot waits and the builds.
  notes: RunNotes;
};

export type SlotWait = { task: string; waitedMs: number };

const pendingOf = (notes: RunNotes) => (notes.cleanupPending as string[] | undefined) ?? [];

function refuseInput({ context, task, forwarded, json = false, shards }: RunInput): void {
  const { manifest } = context;
  const definition = manifest.tasks[task];

  if (!definition) {
    reject('task_unknown');
  }

  if (shards !== undefined && !definition.parallel) {
    reject('task_shards_invalid');
  }

  if (forwarded.length && definition.forwardArgs !== 'append') {
    reject('task_arguments_not_allowed');
  }

  if (json && requiresTerminal(manifest, task)) {
    reject('interactive_json_not_allowed');
  }
}

/**
 * Tasks.Run: runs a task after the tasks it depends on, each in a one-off container or inside its
 * running service, and removes what it started. A task with a parallel block runs as shards.
 *
 * @returns The task, the tasks completed in order and, when they apply, the shards, the waits for
 *   machine slots and the images built; with the run's `notes`, which also go first among the
 *   fields of a refusal and, on a defect, into the trace's report.
 * @error `task_unknown`: the task is not in ace.yaml.
 * @error `task_shards_invalid`: `--shards` was given for a task with no parallel block.
 * @error `task_arguments_not_allowed`: arguments were given to a task that takes none.
 * @error `interactive_json_not_allowed`: the task needs the terminal and the caller asked for JSON.
 * @error `compose_failed`: Compose refused a build or the start of the services the task requires;
 *   its exit code goes in the field `childExitCode`.
 * @error `task_failed`: a step exited with an error; the field `childExitCode` holds its code.
 * @error `task_limits_unwritable`, `shard_limits_unwritable`: the file with the limits of a step
 *   could not be written.
 * @error `slot_request_exceeds_capacity`, `slot_pool_unusable`: the shards cannot take their slots.
 * @error `operation_cancelled`: the wait for a machine slot was cancelled.
 * @error `task_shard_failed`: a shard failed, with `operation_cancelled`, `operation_timeout` and
 *   `cleanup_incomplete` when they apply and the field `childExitCode`; or a task it depends on
 *   failed first, with that task's identifiers and the field `shards`.
 * @error `cleanup_incomplete`: alone or beside the step's own identifiers, a container of the run
 *   could not be proven gone; the field `cleanupPending` says which.
 * @error What the Compose model, the plan, the environment files, the builds, the slot pool, the
 *   recovery of earlier runs, `Tasks.Exec` and Docker refuse passes through.
 */
export function createRun({
  compose,
  inspection,
  cleanupDocker,
  cleanupTimeoutMs = claimDeadlineMs,
  teardownCompose,
  teardownInspection,
  shardHost,
  builds,
  cancel = () => {},
  trace,
}: {
  compose: Compose;
  inspection: DockerInspection;
  // Built on a signal the caller never aborts, so cleanup still runs after a cancellation.
  cleanupDocker: Docker;
  // Programmatic test seam: no manifest or environment override of the production bound.
  cleanupTimeoutMs?: number;
  // Built on a signal a cancel does not reach, so shard teardowns still run after one; only a
  // second signal (or their own timeout) ends them.
  teardownCompose?: Compose;
  teardownInspection?: DockerInspection;
  shardHost?: ShardHost;
  // Reuses images built by other copies of the project; without it every run builds.
  builds?: SharedBuilds;
  cancel?: () => void;
  trace: Trace;
}) {
  // The step counter and the clean-up deadlines are the factory's: one factory numbers the
  // containers of every run it does, as the startup tasks of one `ace up` need.
  const shared = createRunShared({
    compose,
    inspection,
    teardownCompose,
    teardownInspection,
    trace,
  });

  return operation({
    name: 'Tasks.Run',
    trace,
    validate,

    async process(input: RunInput, { invocation, planned }): Promise<RunOutput> {
      const state = createRunState(
        { compose, cleanupDocker, cleanupTimeoutMs, builds, shardHost, trace },
        shared,
        input.task,
      );

      return withNotes(state, trace.report, async () => {
        try {
          const { context, task, forwarded, shards } = input;
          const waits = input.wait ?? true;
          const slotWaits: SlotWait[] = [];
          const order = planned.tasks.map((entry) => entry.id);
          const completed: string[] = [];
          state.notes.task = task;
          state.notes.order = order;
          state.notes.completed = completed;
          state.notes.halted = order;
          state.notes.cleanupComplete = true;

          await withRunAdmission(context.composeProject, async () => {
            state.owner = openRunOwner({ project: context.composeProject, task, cancel });
            await state.owner;
          });

          await reporting(state, () =>
            removeStandins(state.cleanupDocker, context.composeProject, pendingOf(state.notes)),
          );

          await reporting(state, () =>
            recoverTaskRuns(state.cleanupDocker, context.composeProject, pendingOf(state.notes)),
          );

          const started = await startPrerequisites(state, { context, invocation, planned, waits });
          const built = started.length ? { builds: started } : {};
          const target = planned.tasks.find(({ id }) => id === task);

          for (const entry of planned.tasks) {
            if (entry.id === task && entry.parallel) {
              const sharded = await runShards(state, {
                context,
                invocation,
                planned,
                task: entry,
                flag: shards,
                forwarded,
                waits,
              }).catch((error) => {
                if (error instanceof Rejection) {
                  state.notes.halted = [];
                }

                throw error;
              });

              completed.push(entry.id);
              state.notes.halted = [];

              return {
                task,
                completed,
                shards: sharded,
                ...(slotWaits.length ? { slotWaits } : {}),
                ...built,
              };
            }

            const held =
              context.manifest.tasks[entry.id].cpus === undefined
                ? null
                : await holdSlots(state, context, entry, waits).catch((error) => {
                    if (!(error instanceof Rejection)) {
                      throw error;
                    }

                    state.notes.halted = order.slice(order.indexOf(entry.id));

                    if (target?.parallel) {
                      return notStarted(target, entry.id, shards, forwarded, error);
                    }

                    throw error;
                  });

            if (held) {
              slotWaits.push({ task: entry.id, waitedMs: held.waitedMs });
              state.notes.slotWaits = slotWaits;
            }

            let failure: StepEnd;

            try {
              failure = await endOf(state, () => runTask(state, context, invocation, entry));
            } finally {
              await held?.release();
            }

            if (failure) {
              state.notes.halted = order.slice(order.indexOf(entry.id) + 1);

              // Every step of a plain run carries the run's own label, so one look finds them all.
              const swept =
                entry.mode === 'run'
                  ? await sweep(state, context.composeProject, [state.operationId])
                  : new Set<string>();

              const result =
                swept.size && !failure.errors.some(({ id }) => id === 'cleanup_incomplete')
                  ? renamed(failure, [...failure.errors, 'cleanup_incomplete'])
                  : failure;

              if (swept.size) {
                state.notes.cleanupComplete = false;
              }

              if (target?.parallel) {
                return notStarted(target, entry.id, shards, forwarded, result);
              }

              throw result;
            }

            completed.push(entry.id);
          }

          state.notes.halted = [];

          return { task, completed, ...(slotWaits.length ? { slotWaits } : {}), ...built };
        } finally {
          await (await state.owner)?.close(state.notes.cleanupComplete !== true);
          state.owner = undefined;
        }
      });
    },
  });

  // The refusals known before anything runs: the input, the Compose model and the plan.
  async function validate(input: RunInput) {
    refuseInput(input);

    const { context, task, forwarded } = input;
    const invocation = await compose.prepare({ context });

    return { invocation, planned: planTask(context.manifest, invocation.model, task, forwarded) };
  }
}
