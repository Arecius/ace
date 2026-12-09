import { operation } from '@/core/operation.ts';
import { type Docker, tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import { claimObservationMs, claimPauseMs } from '@/tasks/lib/nameClaim.ts';
import { pause, removing } from '@/tasks/lib/removal.ts';
import type { RunNotes } from '@/tasks/lib/runState.ts';

type ClaimNameInput = {
  docker: Docker;
  composeProject: string;
  operationLabel: string;
  // The step's container name.
  name: string;
  // The step's own image, which the holder is created from.
  image: string;
  // The label's clean-up deadline.
  deadline: number;
  // Where a container of the step removed on the way is reported (`removedContainers`).
  notes: RunNotes;
};

/**
 * Tasks.ClaimName: holds a step's container name with a container of Ace's own, which never
 * starts and is removed after observation, to prove that no create request for that name is still
 * on its way to Docker. It tries until the name holds, is refused or the deadline passes.
 *
 * @returns Whether the name was held and its holder removed.
 */
export const ClaimName = operation({
  name: 'Tasks.ClaimName',
  context: ({ operationLabel, name }: ClaimNameInput) => ({ operationLabel, name }),
  process,
});

async function process(input: ClaimNameInput): Promise<boolean> {
  let claim: 'held' | 'again' | 'refused' = 'again';

  while (claim === 'again' && Date.now() < input.deadline) {
    claim = await tryClaim(input);
  }

  return claim === 'held';
}

// One try at holding the step's container name with a container of Ace's own, which never
// starts and is removed after observation. This establishes only a temporary reservation;
// runContainer also observes create events after release. It uses the step's own image; while
// the engine does not have that image (a pull that was ended) the name is tried `again`, and
// nothing is proven if it never comes. A container of the step that has the name is removed and
// the name tried `again`, as it is while Docker is still creating or removing one. `refused`: the
// name is another project's or another run's, or Docker could not do what was asked.
async function tryClaim(input: ClaimNameInput): Promise<'held' | 'again' | 'refused'> {
  const { docker, composeProject, operationLabel, name, image, deadline, notes } = input;
  let createdId: string | undefined;
  let held = false;
  let freed = true;
  let creationFailed = false;
  let createdSuccessfully = false;
  let created: ProcessOutcome | null | undefined;

  try {
    created = await tryCommand(
      docker,
      [
        'create',
        '--name',
        name,
        '--label',
        `com.docker.compose.project=${composeProject}`,
        '--label',
        `dev.ace.operation=${operationLabel}`,
        '--label',
        'dev.ace.standin=true',
        '--network',
        'none',
        '--pull',
        'never',
        image,
        // Never run, but an image with no command of its own refuses a container without one.
        'true',
      ],
      deadline,
    );

    if (created && processSucceeded(created)) {
      createdSuccessfully = true;
      createdId = created.stdout.trim() || undefined;
      held = Boolean(createdId);
      await pause(Math.max(0, Math.min(claimObservationMs, deadline - Date.now())));
    }
  } catch {
    creationFailed = true;
  } finally {
    // If the response was lost, recover the ID from the unique name, verifying both labels.
    // Once an ID is known, even an unrelated replacement under the name cannot be removed.
    if (createdSuccessfully || creationFailed) {
      try {
        const looked = await tryInspect(docker, 'container', createdId ?? name, deadline);

        if (!looked) {
          freed = false;
        } else if (!looked.inspection && held) {
          held = false;
        } else if (looked.inspection) {
          const { inspection: inspected } = looked;
          const labels = inspected.Config?.Labels ?? {};

          if (
            !inspected.Id ||
            labels['com.docker.compose.project'] !== composeProject ||
            labels['dev.ace.operation'] !== operationLabel ||
            labels['dev.ace.standin'] !== 'true'
          ) {
            freed = false;
          } else {
            const removed = await tryCommand(docker, ['rm', '--force', inspected.Id], deadline);

            freed = removed !== null && processSucceeded(removed);
          }
        }
      } catch {
        freed = false;
      }
    }
  }

  if (held) {
    return freed ? 'held' : 'refused';
  }

  if (!created || creationFailed || !freed) {
    return 'refused';
  }

  if (createdSuccessfully && createdId) {
    return Date.now() < deadline ? 'again' : 'refused';
  }

  // Not pulled yet, or gone: the step's container cannot be told apart from one still coming.
  if (/no such image/i.test(created.stderr)) {
    await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

    return 'again';
  }

  if (!/already in use/i.test(created.stderr)) {
    return 'refused';
  }

  const looked = await tryInspect(docker, 'container', name, deadline);

  if (!looked) {
    return 'refused';
  }

  const { inspection: inspected } = looked;

  // Taken, though no container has the name yet: Docker is still creating it.
  if (!inspected) {
    await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

    return 'again';
  }

  const labels = inspected.Config?.Labels ?? {};

  const owned =
    labels['com.docker.compose.project'] === composeProject &&
    labels['dev.ace.operation'] === operationLabel;

  if (!owned) {
    return 'refused';
  }

  if (inspected.State?.Status === 'removing') {
    await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

    return 'again';
  }

  if (!inspected.Id) {
    return 'refused';
  }

  const removal = await tryCommand(docker, ['rm', '--force', inspected.Id], deadline);

  if (!removal) {
    return 'refused';
  }

  if (!processSucceeded(removal)) {
    if (!removing.test(removal.stderr)) {
      return 'refused';
    }

    await pause(Math.max(0, Math.min(claimPauseMs, deadline - Date.now())));

    return 'again';
  }

  // The same list as Tasks.RemoveOwnedContainers', which shards that end at once add to.
  const removed = (notes.removedContainers as string[] | undefined) ?? [];
  notes.removedContainers = removed;
  removed.push(inspected.Id ?? name);

  return 'again';
}
