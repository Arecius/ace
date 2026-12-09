import { probeUnavailableExit } from '@/docker/operations/runHelperContainer.ts';

// A copy of a large volume runs well past Docker's usual 30-second call deadline.
export const copyDeadlineMs = 6 * 60 * 60 * 1000;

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
  `cp --reflink=always "$f" /to/probe 2>/dev/null || exit ${probeUnavailableExit}; ` +
  'rm -f /to/probe; echo reflink';

// A hash of every entry's path, type, size, mode and owner under /v; directories leave out their
// size, which differs between a directory and its copy.
export const listingScript =
  "cd /v && { find . ! -type d -exec stat -c '%n|%F|%s|%a|%u:%g' {} +; " +
  "find . -type d -exec stat -c '%n|%a|%u:%g' {} +; } | LC_ALL=C sort | sha256sum | cut -d ' ' -f 1";
