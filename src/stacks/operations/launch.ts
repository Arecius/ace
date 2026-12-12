import { StartComposeServices } from '@/docker/operations/startComposeServices.ts';
import { operation, rejectTool } from '@/core/operation.ts';
import type { Compose, DockerInspection, ComposeInvocation } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { isNameConflict } from '@/stacks/lib/upPlanning.ts';
import { refuseOnlyRunning, refuseRunningStack } from '@/stacks/lib/runningStack.ts';
import { ownedContainers } from '@/stacks/queries/ownedContainers.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';

type LaunchInput = {
  compose: Compose;
  inspection: DockerInspection;
  context: DerivedContext;
  // The Compose invocation the stack was prepared with, and its model.
  prepared: ComposeInvocation;
  roots: string[];
  // The services that must end up with a container.
  runtime: string[];
  // How long to wait before the one retry of a name conflict.
  conflictRetryMs: number;
};

/**
 * Stacks.Launch: starts the root services detached with `compose up -d`. Another `ace up` of the
 * same workspace can create the same objects at the same moment; without a lock the loser sees a
 * name conflict, looks at the containers again, and if the other command has not won either, tries
 * once more.
 *
 * @error `stack_already_running` (`workspace`, `services`): after a name conflict, the other `up`
 *   has brought the stack up.
 * @error `stack_start_conflict`: Compose found the names taken twice and no other `up` brought the
 *   stack up; its exit code goes in the field `childExitCode`.
 * @error `compose_failed`: Compose refused; its exit code goes in the field `childExitCode`.
 */
export const Launch = operation({
  name: 'Stacks.Launch',
  process,
});

async function process(request: LaunchInput): Promise<void> {
  const { compose, prepared, roots, conflictRetryMs } = request;
  const command = { compose, invocation: prepared, services: roots, detached: true, steps: true };
  const result = (await StartComposeServices.execute(command))!;

  if (processSucceeded(result)) {
    return;
  }

  if (isNameConflict(result.stderr)) {
    await refuseOnlyRunning(() => findRunning(request));

    await new Promise((resolve) => {
      setTimeout(resolve, conflictRetryMs);
    });

    const again = await StartComposeServices.execute({ ...command, bestEffort: true });

    if (again && processSucceeded(again)) {
      return;
    }

    if (again && isNameConflict(again.stderr)) {
      await refuseOnlyRunning(() => findRunning(request));

      rejectTool('docker compose', 'stack_start_conflict', again, {
        childExitCode: again.exitCode,
      });
    }
  }

  rejectTool('docker compose', 'compose_failed', result, {
    childExitCode: result.exitCode,
  });
}

// Refuses when the other `up` has brought the stack up.
async function findRunning(request: LaunchInput): Promise<void> {
  const { context, inspection, prepared, runtime } = request;

  refuseRunningStack(await ownedContainers(inspection, context), {
    context,
    model: prepared.model,
    runtime,
  });
}
