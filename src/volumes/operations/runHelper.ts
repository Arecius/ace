import { operation, reject, rejectTool } from '@/core/operation.ts';
import {
  type RunHelperContainerInput,
  RunHelperContainer,
  probeUnavailableExit,
} from '@/docker/operations/runHelperContainer.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';

/** Runs a volume script and interprets its exit status.
 * @returns The script's standard output.
 * @error `volume_copy_tool_missing`: the helper image lacks a required tool.
 * @error `volume_reflink_unavailable`: the filesystem or copy tool does not support a reflink.
 * @error `volume_copy_failed`: the command or script failed.
 * @error `permission_denied`: Docker reported a permission refusal.
 */
export const RunHelper = operation({
  name: 'Volumes.RunHelper',
  validate,

  process(_input, stdout) {
    return stdout;
  },
});

async function validate(input: RunHelperContainerInput): Promise<string> {
  const result = await RunHelperContainer.execute(input);

  if (result.exitCode === 127) {
    return reject('volume_copy_tool_missing');
  }

  if (result.exitCode === probeUnavailableExit) {
    return reject('volume_reflink_unavailable');
  }

  if (!processSucceeded(result)) {
    return rejectTool('docker', 'volume_copy_failed', result);
  }

  return result.stdout;
}
