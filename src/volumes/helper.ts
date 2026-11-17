import { type OperationResult, succeed, toolFailure, fail } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

// A copy of a large volume runs well past Docker's usual 30-second call deadline.
export const copyDeadlineMs = 6 * 60 * 60 * 1000;

// Runs a shell script in a throwaway container of `image` with the given volume mounts, as root,
// with no network: the image is one the stack already uses, so nothing is pulled. Exit 127 means
// the image lacks a tool the script needs.
export async function runHelper(
  docker: Docker,
  {
    image,
    mounts,
    script,
    deadlineMs = 60000,
  }: { image: string; mounts: string[]; script: string; deadlineMs?: number },
): Promise<OperationResult<string>> {
  const result = await docker.command(
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--user',
      '0',
      '--entrypoint',
      'sh',
      ...mounts.flatMap((mount) => ['-v', mount]),
      image,
      '-c',
      script,
    ],
    Date.now() + deadlineMs,
  );

  if (!result.success) {
    return result;
  }

  if (result.data.exitCode === 127) {
    return fail('volume_copy_tool_missing');
  }

  if (!processSucceeded(result.data)) {
    return toolFailure('docker', 'volume_copy_failed', result.data);
  }

  return succeed(result.data.stdout);
}

// Kilobytes the volume at /v holds, then kilobytes free on the filesystem it lives on.
export const sizeScript = "du -sk /v | cut -f1; df -Pk /v | tail -n 1 | awk '{print $4}'";

// Prints the first entry of /v, so empty output means an empty volume.
export const firstEntryScript = 'find /v -mindepth 1 -maxdepth 1 | head -n 1';

export const copyScript = 'cp -a /from/. /to/';

// A hash of every entry's path, type, size, mode and owner under /v; directories leave out their
// size, which differs between a directory and its copy.
export const listingScript =
  "cd /v && { find . ! -type d -exec stat -c '%n|%F|%s|%a|%u:%g' {} +; " +
  "find . -type d -exec stat -c '%n|%a|%u:%g' {} +; } | LC_ALL=C sort | sha256sum | cut -d ' ' -f 1";
