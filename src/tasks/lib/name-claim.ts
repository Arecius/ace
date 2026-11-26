// Holding a step's container name with a container of Ace's own, to prove that no create
// request for that name is still on its way to Docker.
import { tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { type ProcessOutcome, processSucceeded } from '@/infrastructure/process.ts';
import { pause, removing } from '@/tasks/lib/owned-containers.ts';
import { cleanupDeadline, type RunState } from '@/tasks/lib/run-state.ts';

// Docker can finish creating a step's container after the Compose client that asked for it was
// ended: on a real engine, Ctrl-C or SIGTERM ends `docker compose run` within a tenth of a second,
// and the container appears later, in state Created, or stays running. So every step's container
// has a name of its own and a create-event watch started before Compose. A name holder alone
// cannot prove that an earlier create request will not reach Docker after its release.
export const claimDeadlineMs = 20000;

export const claimPauseMs = 100;
// Observe the holder after queued Docker work has had a turn, before releasing its name.
const claimObservationMs = 250;

// One try at holding the step's container name with a container of Ace's own, which never
// starts and is removed after observation. This establishes only a temporary reservation;
// runContainer also observes create events after release. It uses the step's own image; while
// the engine does not have that image (a pull that was ended) the name is tried `again`, and
// nothing is proven if it never comes. A container of the step that has the name is removed and
// the name tried `again`, as it is while Docker is still creating or removing one. `refused`: the
// name is another project's or another run's, or Docker could not do what was asked.
async function tryClaim(
  state: RunState,
  composeProject: string,
  operationLabel: string,
  name: string,
  image: string,
  deadline: number,
): Promise<'held' | 'again' | 'refused'> {
  const { notes } = state;
  let createdId: string | undefined;
  let held = false;
  let freed = true;
  let creationFailed = false;
  let createdSuccessfully = false;
  let created: ProcessOutcome | null | undefined;

  try {
    created = await tryCommand(
      state.cleanupDocker,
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
        const looked = await tryInspect(
          state.cleanupDocker,
          'container',
          createdId ?? name,
          deadline,
        );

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
            const removed = await tryCommand(
              state.cleanupDocker,
              ['rm', '--force', inspected.Id],
              deadline,
            );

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

  const looked = await tryInspect(state.cleanupDocker, 'container', name, deadline);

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

  const removal = await tryCommand(state.cleanupDocker, ['rm', '--force', inspected.Id], deadline);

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

  // The same list as removeOwnedContainers', which shards that end at once add to.
  const removed = (notes.removedContainers as string[] | undefined) ?? [];
  notes.removedContainers = removed;
  removed.push(inspected.Id ?? name);

  return 'again';
}

// Tries to hold the step's container name until it holds, is refused or claimDeadlineMs passes.
export async function claimName(
  state: RunState,
  {
    composeProject,
    operationLabel,
    name,
    image,
  }: { composeProject: string; operationLabel: string; name: string; image: string },
): Promise<boolean> {
  const deadline = cleanupDeadline(state, operationLabel);
  let claim: 'held' | 'again' | 'refused' = 'again';

  while (claim === 'again' && Date.now() < deadline) {
    claim = await tryClaim(state, composeProject, operationLabel, name, image, deadline);
  }

  return claim === 'held';
}
