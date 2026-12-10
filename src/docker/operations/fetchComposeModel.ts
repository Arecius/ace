import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { ComposeInput } from '@/docker/lib/compose.ts';
import { ComposeSchema, type ComposeModel } from '@/docker/lib/composeModel.ts';
import { DockerReadCaptureBytes, processSucceeded } from '@/infrastructure/process/request.ts';

/** Renders and parses the merged service and resource definitions of a Compose project.
 * @returns The rendered Compose model.
 * @error `compose_failed`, `permission_denied`: Compose refused to render the model, with its childExitCode.
 * @error `compose_output_invalid`: the rendered model was truncated or unreadable.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish.
 */
export const FetchComposeModel = operation({
  name: 'Docker.FetchComposeModel',
  validate,
  process(_input, model) {
    return model;
  },
});

async function validate({ compose, invocation }: ComposeInput): Promise<ComposeModel> {
  const outcome = await compose.command({
    invocation,
    argv: ['config', '--format', 'json'],
    captureBytes: DockerReadCaptureBytes,
  });

  if (outcome.truncated) {
    reject('compose_output_invalid');
  }

  if (!processSucceeded(outcome)) {
    rejectTool('docker compose', 'compose_failed', outcome, { childExitCode: outcome.exitCode });
  }

  let parsed;

  try {
    parsed = ComposeSchema.safeParse(JSON.parse(outcome.stdout));
  } catch {
    reject('compose_output_invalid');
  }

  return parsed.success ? parsed.data : reject('compose_output_invalid');
}
