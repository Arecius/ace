import { Prepare } from '@/stacks/operations/prepare.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Compose, Docker, DockerInspection } from '@/docker/docker.ts';
import { FetchCapacity } from '@/slots/operations/fetchCapacity.ts';
import { Acquire } from '@/slots/operations/acquire.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';
import type { SlotLease } from '@/slots/pool.ts';
import { waitNotice } from '@/tasks/lib/slotNotices.ts';
import { hostPlace, planTask } from '@/tasks/lib/plan.ts';
import { type ShardRun } from '@/tasks/shards.ts';
import { claimDeadlineMs } from '@/tasks/lib/nameClaim.ts';
import { SweepContainers } from '@/tasks/operations/sweepContainers.ts';
import { notStarted } from '@/tasks/lib/notStarted.ts';
import { RunShards } from '@/tasks/operations/runShards.ts';
import { RunStep, type StepScope } from '@/tasks/operations/runStep.ts';
import { StartPrerequisites } from '@/tasks/operations/startPrerequisites.ts';
import { HoldAdmission } from '@/runs/operations/holdAdmission.ts';
import { Open } from '@/runs/operations/open.ts';
import { Recover } from '@/runs/operations/recover.ts';
import { RemoveStandins } from '@/runs/operations/removeStandins.ts';
import { requiresTerminal } from '@/tasks/lib/validation.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import type { BuildDependencies, BuildResult } from '@/stacks/operations/build.ts';
import {
  addNotes,
  endOf,
  newRunCounters,
  newRunState,
  renamed,
  reporting,
  withNotes,
} from '@/tasks/lib/runState.ts';
import type {
  PlannedTask,
  RunCounters,
  RunNotes,
  RunState,
  ShardHost,
  StepEnd,
} from '@/tasks/runState.ts';

export { addNotes };

export type { RunNotes, ShardHost };

export type RunInput = {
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
  builds?: BuildDependencies;
  cancel?: () => void;
  // The numbering shared by the runs of one command. Omit for a command that runs one task.
  runs?: RunCounters;
  context: DerivedContext;
  task: string;
  forwarded: string[];
  // Where relative arguments start; the workspace folder when not given.
  directory?: string;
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
  // Each image the run needed: reused from an identical build or built now. Not `builds`: that is
  // the key of the stack's own builds in the report of an `up`.
  taskBuilds?: BuildResult[];
  // What the run did on the way, in the order it happened, for the caller's report: the task, the
  // order, the tasks completed and halted, whether the cleanup completed and, when they apply, the
  // pending cleanup, the containers removed, the shards, the slot waits and the builds (`taskBuilds`).
  notes: RunNotes;
};

export type SlotWait = { task: string; waitedMs: number };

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
 * @error What the Compose model, the plan, the slot pool, the recovery of earlier runs and Docker
 *   refuse passes through, as do the refusals of `Tasks.StartPrerequisites`, `Tasks.RunStep` (the
 *   environment files, `Tasks.Exec`, `Tasks.RunContainer`) and `Tasks.RunShards`.
 */
export const Run = operation({
  name: 'Tasks.Run',
  validate,

  process,
});

async function validate(input: RunInput) {
  refuseInput(input);

  const { compose, context, task, forwarded } = input;
  const invocation = await Prepare.execute({ compose, context });

  return {
    invocation,
    planned: await planTask(
      context.manifest,
      invocation.model,
      task,
      forwarded,
      hostPlace(context, input.directory),
    ),
  };
}

async function process(
  input: RunInput,
  { invocation, planned }: Awaited<ReturnType<typeof validate>>,
): Promise<RunOutput> {
  const { cancel = () => {} } = input;

  const state = newRunState(
    { ...input, cleanupTimeoutMs: input.cleanupTimeoutMs ?? claimDeadlineMs },
    input.runs ?? newRunCounters(),
    input.task,
  );

  return withNotes(state, async () => {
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

      await HoldAdmission.execute({
        project: context.composeProject,
        work: async () => {
          state.owner = Open.execute({
            registration: {
              project: context.composeProject,
              task,
              cancel,
              notice: hostOf(state).notice,
            },
          });

          await state.owner;
        },
      });

      const scope = scopeOf(state, (await state.owner)!.path);

      await reporting(state.notes, () =>
        RemoveStandins.execute({
          docker: state.cleanupDocker,
          project: context.composeProject,
          earlier: pendingOf(state.notes),
        }),
      );

      await reporting(state.notes, () =>
        Recover.execute({
          docker: state.cleanupDocker,
          project: context.composeProject,
          earlier: pendingOf(state.notes),
        }),
      );

      const started = await StartPrerequisites.execute({
        compose: state.compose,
        docker: state.cleanupDocker,
        builds: state.builds,
        context,
        invocation,
        planned,
        waits,
        notes: state.notes,
      });

      const built = started.length ? { taskBuilds: started } : {};
      const target = planned.tasks.find(({ id }) => id === task);

      for (const entry of planned.tasks) {
        if (entry.id === task && entry.parallel) {
          const sharded = await RunShards.execute({
            scope,
            live: state.live,
            lasting: state.lasting,
            operationId: state.operationId,
            host: hostOf(state),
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
            : await holdSlots(state.cleanupDocker, hostOf(state), context, entry, waits).catch(
                (error) => {
                  if (!(error instanceof Rejection)) {
                    throw error;
                  }

                  state.notes.halted = order.slice(order.indexOf(entry.id));

                  if (target?.parallel) {
                    return notStarted(target, entry.id, shards, forwarded, error);
                  }

                  throw error;
                },
              );

        if (held) {
          slotWaits.push({ task: entry.id, waitedMs: held.waitedMs });
          state.notes.slotWaits = slotWaits;
        }

        let failure: StepEnd;

        try {
          failure = await endOf(state.notes, () =>
            RunStep.execute({
              ...scope,
              steps: state.live,
              operationLabel: state.operationId,
              context,
              invocation,
              step: entry,
            }),
          );
        } finally {
          await held?.release();
        }

        if (failure) {
          state.notes.halted = order.slice(order.indexOf(entry.id) + 1);

          // Every step of a plain run carries the run's own label, so one look finds them all.
          const swept =
            entry.mode === 'run'
              ? await SweepContainers.execute({
                  docker: state.cleanupDocker,
                  composeProject: context.composeProject,
                  labels: [state.operationId],
                  cleanup: state.cleanup,
                  notes: state.notes,
                })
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
}

function scopeOf(state: RunState, owner: string): StepScope {
  return {
    docker: state.cleanupDocker,
    cleanup: state.cleanup,
    names: state.names,
    notes: state.notes,
    owner,
    task: state.task,
    temporaryFolder: hostOf(state).temporaryFolder,
  };
}

function pendingOf(notes: RunNotes): string[] {
  return (notes.cleanupPending as string[] | undefined) ?? [];
}

function refuseInput(input: RunInput): void {
  const { context, task, forwarded, json = false, shards } = input;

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

// A step that declares cpus holds them from the machine's pool while it runs, waiting first while
// other runs hold too much; its timeout starts once it holds them.
async function holdSlots(
  docker: Docker,
  host: ShardHost,
  context: DerivedContext,
  task: PlannedTask,
  waits: boolean,
): Promise<{ waitedMs: number; release: () => Promise<void> }> {
  const definition = context.manifest.tasks[task.id];
  const cpus = definition.cpus!;
  const memoryBytes = definition.memoryBytes ?? null;
  const capacity = await FetchCapacity.execute({ docker });
  const started = performance.now();
  let lease: SlotLease;

  try {
    lease = await Acquire.execute({
      dir: host.slotsDir ?? (await FetchFolder.execute({})),
      cpus,
      ...(memoryBytes === null ? {} : { memoryBytes }),
      capacity: {
        cpus: capacity.cpus,
        ...(memoryBytes === null ? {} : { memoryBytes: capacity.memoryBytes }),
      },
      signal: host.signal,
      owner: { stack: context.composeProject, task: task.id },
      wait: waits,
      onWait: (others, holders) =>
        host.notice(waitNotice(task.id, others, holders, capacity, memoryBytes !== null)),
    });
  } catch (error) {
    if (error instanceof Rejection && error.errors.some(({ id }) => id === 'slot_wait_cancelled')) {
      return reject('operation_cancelled');
    }

    throw error;
  }

  const waitedMs = Math.round(performance.now() - started);

  if (lease.waitedMs) {
    host.notice({ id: 'slot_acquired', task: task.id, seconds: Math.round(waitedMs / 1000) });
  }

  return { waitedMs: lease.waitedMs ? waitedMs : 0, release: lease.release };
}

function defaultShardHost(): ShardHost {
  return {
    temporaryFolder: Deno.env.get('TMPDIR') || '/tmp',
    notice: () => {},
  };
}

// The default host leaves the slot pool's folder to the steps that take slots.
function hostOf(state: RunState): ShardHost {
  return state.shardHost ?? defaultShardHost();
}
