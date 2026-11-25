import { operation, reject, rejectTool, unwrap } from '@/core/operation.ts';
import type { Trace } from '@/core/trace.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import {
  copyDeadlineMs,
  copyScript,
  listingScript,
  readBoth,
  reflinkScript,
  runHelper,
} from '@/volumes/helper.ts';

type CopyInput = {
  composeProject: string;
  key: string;
  source: string;
  target: string;
  image: string;
  // Clone with reflinks instead of copying the bytes; only where a probe showed it works.
  reflink?: boolean;
  // Labels of the new volume; Compose's for the workspace's volume by default.
  labels?: Record<string, string>;
};

/**
 * Volumes.Copy: copies one volume into a new, empty one Compose will adopt as the workspace's,
 * then checks that both list the same entries; a copy that differs is deleted, and the source is
 * never touched.
 *
 * @returns The target volume and the hash of its listing.
 * @error `volume_copy_invalid`: source, target or image is missing, or source and target are one.
 * @error `volume_copy_failed`: Docker refused to create the volume, or the copy or a listing failed.
 * @error `volume_copy_tool_missing`: the image lacks a tool the copy needs.
 * @error `volume_reflink_unavailable`: a reflink clone was asked for where it cannot work.
 * @error `volume_copy_mismatch`: the copy does not list what the source lists, or the source lists
 * nothing.
 */
export function createCopy({ docker, trace }: { docker: Docker; trace: Trace }) {
  return operation({
    name: 'Volumes.Copy',
    trace,
    validate,

    async process({
      composeProject,
      key,
      source,
      target,
      image,
      reflink = false,
      labels = {
        'com.docker.compose.project': composeProject,
        'com.docker.compose.volume': key,
      },
    }: CopyInput) {
      // An empty volume of that name may exist (the plan refused a non-empty one): it is replaced
      // so the new one carries Compose's labels.
      const existing = unwrap(await docker.inspect('volume', target));

      if (existing) {
        await removeTarget(target);
      }

      const created = unwrap(
        await docker.command([
          'volume',
          'create',
          ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
          target,
        ]),
      );

      if (!processSucceeded(created)) {
        return rejectTool('docker', 'volume_copy_failed', created);
      }

      try {
        await runHelper(docker, {
          image,
          mounts: [`${source}:/from:ro`, `${target}:/to`],
          script: reflink ? reflinkScript : copyScript,
          deadlineMs: copyDeadlineMs,
        });

        const [before, after] = await readBoth(
          () => listing(source, image),
          () => listing(target, image),
        );

        if (!before.trim() || before.trim() !== after.trim()) {
          return reject('volume_copy_mismatch');
        }

        return { target, listing: after.trim() };
      } catch (error) {
        await removeTarget(target);

        throw error;
      }
    },
  });

  async function removeTarget(target: string) {
    await docker.command(['volume', 'rm', target]);
  }

  function listing(volume: string, image: string) {
    return runHelper(docker, {
      image,
      mounts: [`${volume}:/v:ro`],
      script: listingScript,
      deadlineMs: copyDeadlineMs,
    });
  }
}

function validate({ source, target, image }: CopyInput) {
  if (!source || !target || !image || source === target) {
    reject('volume_copy_invalid');
  }
}
