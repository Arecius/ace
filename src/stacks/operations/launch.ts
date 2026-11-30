import { operation, rejectTool } from '@/core/operation.ts';
import { type Compose, tryCompose } from '@/stacks/compose.ts';
import type { DockerInspection } from '@/infrastructure/docker.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { isNameConflict } from '@/stacks/lib/upPlanning.ts';
import { refuseOnlyRunning, refuseRunningStack } from '@/stacks/runningStack.ts';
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

  async process({
    compose,
    inspection,
    context,
    prepared,
    roots,
    runtime,
    conflictRetryMs,
  }: LaunchInput): Promise<void> {
    const request = { invocation: prepared, argv: ['up', '-d', ...roots], steps: true };
    const result = await compose.command(request);

    if (processSucceeded(result)) {
      return;
    }

    const findRunning = () =>
      refuseRunningStack({ context, inspection, model: prepared.model, runtime });

    if (isNameConflict(result.stderr)) {
      await refuseOnlyRunning(findRunning);

      await new Promise((resolve) => {
        setTimeout(resolve, conflictRetryMs);
      });

      const again = await tryCompose(compose, request);

      if (again && processSucceeded(again)) {
        return;
      }

      if (again && isNameConflict(again.stderr)) {
        await refuseOnlyRunning(findRunning);

        rejectTool('docker compose', 'stack_start_conflict', again, {
          childExitCode: again.exitCode,
        });
      }
    }

    rejectTool('docker compose', 'compose_failed', result, {
      childExitCode: result.exitCode,
    });
  },
});
