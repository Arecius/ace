import {
  type ContainerCreateWatch,
  WatchContainerCreates,
} from '@/docker/operations/watchContainerCreates.ts';
import { RunComposeService } from '@/docker/operations/runComposeService.ts';
import { operation, reject, Rejection } from '@/core/operation.ts';
import type { Docker, Compose } from '@/docker/docker.ts';
import { type ContainerLook, InspectContainer } from '@/docker/operations/inspectContainer.ts';
import { RemoveContainers } from '@/docker/operations/removeContainers.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process/request.ts';
import { RetrieveContainerLabels } from '@/runs/operations/retrieveContainerLabels.ts';
import { claimPauseMs } from '@/tasks/lib/nameClaim.ts';
import { pause } from '@/tasks/lib/removal.ts';
import { cleanupDeadline, renamed } from '@/tasks/lib/runState.ts';
import type { CleanupClock, Invocation, PlannedTask, RunNotes, StepEnd } from '@/tasks/runState.ts';
import { ClaimName } from '@/tasks/operations/claimName.ts';
import { RemoveOwnedContainers } from '@/tasks/operations/removeOwnedContainers.ts';

export type RunContainerInput = {
  // Where the step runs: the run's Compose, or the one a cancel does not reach for a teardown.
  compose: Compose;
  // Built on a signal the caller never aborts: the watch and the cleanup.
  docker: Docker;
  cleanup: CleanupClock;
  // Step containers started so far, which tells apart the names of a run's steps.
  names: { next: number };
  // Where the step reports its exit code, its pending cleanup and the containers removed.
  notes: RunNotes;
  // The run owner's path, which the container carries as a label.
  owner: string;
  // The task the run was asked for, which every step's container carries as a label.
  task: string;
  // The label value of the step's container, so ending it never ends another step's.
  operationLabel: string;
  composeProject: string;
  invocation: Invocation;
  step: PlannedTask;
  environment: Record<string, string>;
  timeoutMs: number;
  linePrefix?: string;
  // Ends the step early, as a cancel does: the sharded run's task deadline.
  until?: AbortSignal;
};

/**
 * Tasks.RunContainer: runs one step in a one-off container: a name of its own, a create-event
 * watch started before Compose, the run, and the proof that the container and its name are gone
 * afterwards.
 *
 * @returns Nothing.
 * @error `task_failed`: the step exited with an error; its exit code goes in `childExitCode` of
 *   the notes.
 * @error `cleanup_incomplete`: alone or beside the step's own identifiers, the container or its
 *   name could not be proven gone, or the create-event watch did not start; the container's name
 *   goes in `cleanupPending` of the notes, and `childExitCode` is 0 when the step itself ended well.
 * @error What Compose refuses while running the step passes through.
 */
export const RunContainer = operation({
  name: 'Tasks.RunContainer',
  context: ({ operationLabel, step }: RunContainerInput) => ({ operationLabel, task: step.id }),
  process,
});

async function process(input: RunContainerInput): Promise<void> {
  const { compose, docker, cleanup, names, notes, owner, operationLabel, composeProject } = input;
  const { invocation, step: task, environment, timeoutMs, linePrefix, until } = input;

  const labels = await RetrieveContainerLabels.execute({
    operationId: operationLabel,
    owner,
    task: input.task,
  });

  names.next += 1;
  const name = `${composeProject}-${task.service}-${operationLabel}-${names.next}`;

  cleanup.deadlines.delete(operationLabel);

  const watch = await WatchContainerCreates.execute({
    docker,
    name,
    labels: {
      'dev.ace.operation': operationLabel,
      'com.docker.compose.project': composeProject,
    },
    // The stand-in that holds the name is created under the same name and labels.
    without: { 'dev.ace.standin': 'true' },
  });

  const interruptedWithoutCreate = new Set<boolean>();
  const onInterrupt = markInterrupt.bind(null, watch, interruptedWithoutCreate);
  const beforeInterrupt = waitBeforeInterrupt.bind(null, cleanup, operationLabel, watch);

  try {
    // Do not submit a create until the daemon acknowledges its live events stream.
    const startupDeadline = Date.now() + cleanup.timeoutMs;
    let startupTimer: number | undefined;
    let subscribed = false;

    try {
      subscribed = await Promise.race([
        watch.ready,
        new Promise<boolean>((done) => {
          startupTimer = setTimeout(() => done(false), Math.max(0, startupDeadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(startupTimer);
    }

    if (!subscribed) {
      cleanup.deadlines.set(operationLabel, startupDeadline);
      notes.cleanupComplete = false;
      notes.cleanupPending = [...((notes.cleanupPending as string[] | undefined) ?? []), name];

      reject('cleanup_incomplete');
    }

    let result: ProcessOutcome | null = null;
    let refusal: Rejection | null = null;

    try {
      result = await RunComposeService.execute({
        compose,
        invocation,
        command: task.argv,
        service: task.service,
        interactive: task.interactive,
        mounts: task.mounts,
        labels,
        container: name,
        environment,
        timeoutMs,
        linePrefix,
        until,
        beforeInterrupt,
        onInterrupt,
      });
    } catch (error) {
      if (!(error instanceof Rejection)) {
        throw error;
      }

      refusal = error;
    }

    {
      let failure: StepEnd = null;

      if (refusal) {
        failure = new Rejection(refusal.errors, { details: refusal.details });
      } else if (result && !processSucceeded(result)) {
        failure = new Rejection(['task_failed'], {
          details: { stderr: '', exitCode: result.exitCode, truncated: false },
        });
      }

      if (result && !processSucceeded(result)) {
        notes.childExitCode = result.exitCode;
      }

      const image =
        invocation.model.services[task.service]?.image ?? `${composeProject}-${task.service}`;

      const complete = await proveGone({
        docker,
        cleanup,
        notes,
        composeProject,
        operationLabel,
        name,
        image,
        watch,
        result,
        interrupted: interruptedWithoutCreate.has.bind(interruptedWithoutCreate, true),
      });

      if (!complete) {
        notes.cleanupComplete = false;
        notes.cleanupPending = [...((notes.cleanupPending as string[] | undefined) ?? []), name];

        if (!failure) {
          // The command itself ended well: the report says so beside the refusal.
          notes.childExitCode = result?.exitCode ?? null;

          reject('cleanup_incomplete');
        }

        throw renamed(failure, [...failure.errors, 'cleanup_incomplete']);
      }

      if (failure) {
        throw failure;
      }
    }
  } finally {
    await watch.stop(cleanup.deadlines.get(operationLabel));
  }
}

function markInterrupt(watch: ContainerCreateWatch, interrupted: Set<boolean>): void {
  if (!watch.id) {
    interrupted.add(true);
  }
}

async function waitBeforeInterrupt(
  cleanup: CleanupClock,
  operationLabel: string,
  watch: ContainerCreateWatch,
  exited: Promise<unknown>,
): Promise<void> {
  const deadline = cleanupDeadline(cleanup, operationLabel);
  // Leave time for SIGTERM/SIGKILL and ID-verified cleanup within the same bound.
  let timer: number | undefined;

  try {
    await Promise.race([
      watch.created.then(() => (watch.id ? undefined : exited)),
      exited,
      new Promise<void>((done) => {
        timer = setTimeout(done, Math.max(0, deadline - Date.now() - 6000));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Answers whether the step's container and its name were proven gone within the label's clean-up
// deadline, and stops the watch. `interrupted` is read each time: the process runner sets it.
async function proveGone({
  docker,
  cleanup,
  notes,
  composeProject,
  operationLabel,
  name,
  image,
  watch,
  result,
  interrupted,
}: {
  docker: Docker;
  cleanup: CleanupClock;
  notes: RunNotes;
  composeProject: string;
  operationLabel: string;
  name: string;
  image: string;
  // The watch itself: its `id`, `destroyed` and `healthy` change while this runs.
  watch: ContainerCreateWatch;
  // Null when Compose could not be run at all.
  result: ProcessOutcome | null;
  interrupted: () => boolean;
}): Promise<boolean> {
  let complete = false;

  try {
    const deadline = cleanupDeadline(cleanup, operationLabel);

    complete = await RemoveOwnedContainers.execute({
      docker,
      composeProject,
      operationLabel,
      deadline,
      notes,
    });

    if (interrupted() && !watch.id) {
      // Killing a client can leave a submitted create in flight. Keep the confirmed live
      // subscription until the bound, and remove an ID that appears during that time.
      let timer: number | undefined;

      try {
        await Promise.race([
          watch.created,
          new Promise<void>((done) => {
            timer = setTimeout(done, Math.max(0, deadline - Date.now()));
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    const exitedNaturally =
      result !== null &&
      result.exitCode !== null &&
      !result.signal &&
      !result.cancelled &&
      !result.timedOut;

    // Only a reported pull failure before create proves that no create was submitted.
    // An ordinary natural exit can still leave a transport request in flight.
    const pullFailedBeforeCreate =
      exitedNaturally &&
      result.exitCode !== 0 &&
      !result.truncated &&
      (/^image pull failed$/i.test(result.stderr.trim()) ||
        /^[ \t]*(?:Image[ \t]+)?(\S+)[ \t]+Pulling[ \t]*\r?$[\s\S]*?^[ \t]*(?:Image[ \t]+)?\1[ \t]+Error[ \t]+[^\n]+/m.test(
          result.stderr,
        )) &&
      !/(?:^|\n)\s*Container\s+/.test(result.stderr);

    if (!watch.id && !interrupted() && !pullFailedBeforeCreate) {
      complete &&= await ClaimName.execute({
        docker,
        composeProject,
        operationLabel,
        name,
        image,
        deadline,
        notes,
      });
    }

    if (watch.id) {
      let removed = false;

      while (Date.now() < deadline) {
        const looked: ContainerLook | null = await InspectContainer.execute({
          docker,
          id: watch.id,
          deadline,
          bestEffort: true,
        });

        if (!looked) {
          break;
        }

        const inspected: ContainerLook['inspection'] = looked.inspection;

        if (!inspected) {
          removed = await destroyWitnessed(watch, deadline);
          break;
        }

        const labels = inspected.Config?.Labels ?? {};

        if (
          inspected.Id !== watch.id ||
          inspected.Name !== `/${name}` ||
          labels['com.docker.compose.project'] !== composeProject ||
          labels['dev.ace.operation'] !== operationLabel
        ) {
          break;
        }

        const [removal] = await RemoveContainers.execute({
          docker,
          ids: [watch.id],
          deadline,
          bestEffort: true,
        });

        if (removal === 'removed') {
          removed = true;
          break;
        }

        if (removal === 'refused') {
          break;
        }

        await pause(Math.min(claimPauseMs, Math.max(0, deadline - Date.now())));
      }

      complete &&= removed;
    }

    if (interrupted()) {
      await pause(Math.max(0, deadline - Date.now()));
      complete = false;
    }

    complete &&= watch.healthy && Date.now() < deadline;
  } catch {
    complete = false;
    // A Docker exception is no proof that the container or its name holder is gone.
  } finally {
    const observed = await watch.stop(
      Math.max(Date.now() + 1000, cleanup.deadlines.get(operationLabel) ?? 0),
    );

    complete &&= observed;
  }

  return complete;
}

// Docker forgets a container before it sends the destroy event, so an inspection can find it gone
// a moment before the watch hears of it: measured up to 213 ms later on a busy engine. The event
// is waited for within the clean-up deadline instead of being read once.
async function destroyWitnessed(watch: ContainerCreateWatch, deadline: number): Promise<boolean> {
  let timer: number | undefined;

  try {
    await Promise.race([
      watch.gone,
      new Promise<void>((done) => {
        timer = setTimeout(done, Math.max(0, deadline - Date.now()));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }

  return watch.destroyed;
}
