import { operation } from '@/core/operation.ts';
import { type ComposeInput, tryCompose } from '@/docker/lib/compose.ts';
import { DockerReadCaptureBytes, processSucceeded } from '@/infrastructure/process/request.ts';

type FetchComposeServiceHashesInput = ComposeInput & { services: string[]; bestEffort?: boolean };

/** Reads the configuration hashes for the selected service definitions.
 * @returns The parsed hashes (null if unreadable), or null if the command returned no usable output.
 * @error `operation_cancelled`, `operation_timeout`: Compose did not finish, unless bestEffort is set.
 */
export const FetchComposeServiceHashes = operation({
  name: 'Docker.FetchComposeServiceHashes',
  validate,
  process(_input, hashes) {
    return hashes;
  },
});

async function validate({
  compose,
  invocation,
  services,
  bestEffort,
}: FetchComposeServiceHashesInput) {
  const request = {
    invocation,
    argv: ['config', '--hash', services.join(',')],
    captureBytes: DockerReadCaptureBytes,
  };

  const outcome = bestEffort ? await tryCompose(compose, request) : await compose.command(request);

  if (!outcome || !processSucceeded(outcome) || outcome.truncated) {
    return null;
  }

  return { hashes: parseHashes(outcome.stdout) };
}

function parseHashes(stdout: string): Map<string, string> | null {
  const lines = stdout.trim().split('\n');
  const pairs = lines.map((line) => line.trim().split(/\s+/));
  const hashes = new Map(pairs.map(([service, hash]) => [service, hash]));
  const whole = pairs.every((parts) => parts.length === 2) && hashes.size === lines.length;

  return whole ? hashes : null;
}
