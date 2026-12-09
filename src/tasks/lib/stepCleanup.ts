// The proof, after a step's Compose client ended, that the step's container and its name are
// gone: the look by label, the name claim, and the removal of a container whose create was seen.
import { type Docker, tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { claimPauseMs } from '@/tasks/lib/nameClaim.ts';
import { pause, removing } from '@/tasks/lib/removal.ts';
import { cleanupDeadline, type RunState } from '@/tasks/lib/runState.ts';
import { ClaimName } from '@/tasks/operations/claimName.ts';
import { RemoveOwnedContainers } from '@/tasks/operations/removeOwnedContainers.ts';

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
    // Null when Compose could not be run at all.
    result: ProcessOutcome | null;
    interrupted: () => boolean;
  },
): Promise<boolean> {
  let complete = false;

  try {
    const deadline = cleanupDeadline(state.cleanup, operationLabel);

    complete = await RemoveOwnedContainers.execute({
      docker: state.cleanupDocker,
      composeProject: context.composeProject,
      operationLabel,
      deadline,
      notes: state.notes,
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
        docker: state.cleanupDocker,
        composeProject: context.composeProject,
        operationLabel,
        name,
        image,
        deadline,
        notes: state.notes,
      });
    }

    if (watch.id) {
      let removed = false;

      while (Date.now() < deadline) {
        const looked = await tryInspect(state.cleanupDocker, 'container', watch.id, deadline);

        if (!looked) {
          break;
        }

        const { inspection: inspected } = looked;

        if (!inspected) {
          removed = watch.destroyed;
          break;
        }

        const labels = inspected.Config?.Labels ?? {};

        if (
          inspected.Id !== watch.id ||
          inspected.Name !== `/${name}` ||
          labels['com.docker.compose.project'] !== context.composeProject ||
          labels['dev.ace.operation'] !== operationLabel
        ) {
          break;
        }

        const removal = await tryCommand(
          state.cleanupDocker,
          ['rm', '--force', watch.id],
          deadline,
        );

        if (!removal) {
          break;
        }

        if (processSucceeded(removal)) {
          removed = true;
          break;
        }

        if (!removing.test(removal.stderr)) {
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
      Math.max(Date.now() + 1000, state.cleanup.deadlines.get(operationLabel) ?? 0),
    );

    complete &&= observed;
  }

  return complete;
}
