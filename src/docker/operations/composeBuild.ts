import { operation, rejectTool } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

type ComposeBuildInput = ComposeInput & { services: string[] };

/** Builds the images of the selected services.
 * @returns Nothing.
 * @error `compose_failed`, `permission_denied`: Compose refused the build, with its childExitCode.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const ComposeBuild = operation({
  name: 'Docker.ComposeBuild',
  validate,
  process() {},
});

async function validate({ compose, invocation, services }: ComposeBuildInput): Promise<void> {
  const outcome = await compose.command({ invocation, argv: ['build', ...services] });

  if (!processSucceeded(outcome)) {
    rejectTool('docker compose', 'compose_failed', outcome, { childExitCode: outcome.exitCode });
  }
}
