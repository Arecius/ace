import { reject, Rejection, rejectTool } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';

// A copy of a large volume runs well past Docker's usual 30-second call deadline.
export const copyDeadlineMs = 6 * 60 * 60 * 1000;

// The exit code a probe script uses for "this cannot work here", apart from a real failure.
const unavailableExit = 75;

// Runs a shell script in a throwaway container of `image` with the given volume mounts, as root,
// with no network: the image is one the stack already uses, so nothing is pulled. Exit 127 means
// the image lacks a tool the script needs; a script's own `unavailable` exit code gives
// `volume_reflink_unavailable`, for a probe whose failure only means another strategy is needed.
// Returns what the script printed.
export async function runHelper(
  docker: Docker,
  options: { image: string; mounts: string[]; script: string; deadlineMs?: number },
): Promise<string> {
  const { image, mounts, script, deadlineMs = 60000 } = options;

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

  if (result.exitCode === 127) {
    return reject('volume_copy_tool_missing');
  }

  if (result.exitCode === unavailableExit) {
    return reject('volume_reflink_unavailable');
  }

  if (!processSucceeded(result)) {
    return rejectTool('docker', 'volume_copy_failed', result);
  }

  return result.stdout;
}

// Both values, read one after the other; the second is read even when the first is refused, and
// the first refusal is the one raised.
export async function readBoth<T>(
  first: () => Promise<T>,
  second: () => Promise<T>,
): Promise<[T, T]> {
  const firstResult = await read(first);
  const secondResult = await read(second);
  const refusal = firstResult.refusal ?? secondResult.refusal;

  if (refusal) {
    throw refusal;
  }

  return [firstResult.value as T, secondResult.value as T];
}

async function read<T>(value: () => Promise<T>): Promise<{ value?: T; refusal?: Rejection }> {
  try {
    return { value: await value() };
  } catch (error) {
    if (!(error instanceof Rejection)) {
      throw error;
    }

    return { refusal: error };
  }
}

// Kilobytes the volume at /v holds, then kilobytes free on the filesystem it lives on.
export const sizeScript = "du -sk /v | cut -f1; df -Pk /v | tail -n 1 | awk '{print $4}'";

// Prints the first entry of /v, so empty output means an empty volume.
export const firstEntryScript = 'find /v -mindepth 1 -maxdepth 1 | head -n 1';

export const copyScript = 'cp -a /from/. /to/';

// A clone that shares the source's blocks until either side writes: instant, and no disk, on a
// filesystem with reflinks (btrfs, XFS, OrbStack). Only after reflinkProbeScript said it works.
export const reflinkScript = 'cp -a --reflink=always /from/. /to/';

// Prints `reflink` when a file of /from clones into /to, `empty` when /from has no file to try;
// exits 75 when the filesystem or the image's `cp` (busybox has no --reflink) cannot.
export const reflinkProbeScript =
  'f=$(find /from -type f -size +0 | head -n 1); ' +
  'if [ -z "$f" ]; then echo empty; exit 0; fi; ' +
  `cp --reflink=always "$f" /to/probe 2>/dev/null || exit ${unavailableExit}; ` +
  'rm -f /to/probe; echo reflink';

// A hash of every entry's path, type, size, mode and owner under /v; directories leave out their
// size, which differs between a directory and its copy.
export const listingScript =
  "cd /v && { find . ! -type d -exec stat -c '%n|%F|%s|%a|%u:%g' {} +; " +
  "find . -type d -exec stat -c '%n|%a|%u:%g' {} +; } | LC_ALL=C sort | sha256sum | cut -d ' ' -f 1";
