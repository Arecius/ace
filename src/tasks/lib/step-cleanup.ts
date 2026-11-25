// The proof, after a step's Compose client ended, that the step's container and its name are
// gone: the look by label, the name claim, and the removal of a container whose create was seen.
import { attempt, type OperationResult } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { claimName, claimPauseMs } from '@/tasks/lib/name-claim.ts';
import { pause, removeOwnedContainers, removing } from '@/tasks/lib/owned-containers.ts';
import { cleanupDeadline, type RunState } from '@/tasks/lib/run-state.ts';

// Answers whether the step's container and its name were proven gone within the label's clean-up
// deadline, and stops the watch. `interrupted` is read each time: the process runner sets it.
export async function proveGone(
  state: RunState,
  {
    context,
    operationLabel,
    name,
    image,
    watch,
    result,
    interrupted,
  }: {
    context: DerivedContext;
    operationLabel: string;
    name: string;
    image: string;
    // The watch itself: its `id`, `destroyed` and `healthy` change while this runs.
    watch: ReturnType<Docker['watchCreates']>;
    result: OperationResult<ProcessOutcome>;
    interrupted: () => boolean;
  },
): Promise<boolean> {
  let complete = false;

  try {
    const deadline = cleanupDeadline(state, operationLabel);
    complete = await removeOwnedContainers(state, context.composeProject, operationLabel);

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
      result.success &&
      result.data.exitCode !== null &&
      !result.data.signal &&
      !result.data.cancelled &&
      !result.data.timedOut;

    // Only a reported pull failure before create proves that no create was submitted.
    // An ordinary natural exit can still leave a transport request in flight.
    const pullFailedBeforeCreate =
      exitedNaturally &&
      result.data.exitCode !== 0 &&
      !result.data.truncated &&
      (/^image pull failed$/i.test(result.data.stderr.trim()) ||
        /^[ \t]*(?:Image[ \t]+)?(\S+)[ \t]+Pulling[ \t]*\r?$[\s\S]*?^[ \t]*(?:Image[ \t]+)?\1[ \t]+Error[ \t]+[^\n]+/m.test(
          result.data.stderr,
        )) &&
      !/(?:^|\n)\s*Container\s+/.test(result.data.stderr);

    if (!watch.id && !interrupted() && !pullFailedBeforeCreate) {
      complete &&= await claimName(state, {
        composeProject: context.composeProject,
        operationLabel,
        name,
        image,
      });
    }

    if (watch.id) {
      let removed = false;

      while (Date.now() < deadline) {
        const inspected = await attempt(null, () =>
          state.cleanupDocker.inspect('container', watch.id!, deadline),
        );

        if (!inspected.success) {
          break;
        }

        if (!inspected.data) {
          removed = watch.destroyed;
          break;
        }

        const labels = inspected.data.Config?.Labels ?? {};

        if (
          inspected.data.Id !== watch.id ||
          inspected.data.Name !== `/${name}` ||
          labels['com.docker.compose.project'] !== context.composeProject ||
          labels['dev.ace.operation'] !== operationLabel
        ) {
          break;
        }

        const removal = await attempt(null, () =>
          state.cleanupDocker.command(['rm', '--force', watch.id!], deadline),
        );

        if (!removal.success) {
          break;
        }

        if (processSucceeded(removal.data)) {
          removed = true;
          break;
        }

        if (!removing.test(removal.data.stderr)) {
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
      Math.max(Date.now() + 1000, state.cleanupDeadlines.get(operationLabel) ?? 0),
    );

    complete &&= observed;
  }

  return complete;
}
