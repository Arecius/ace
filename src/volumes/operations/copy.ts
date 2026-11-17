import { fail, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { operation, type Trace } from '@/infrastructure/trace.ts';
import {
  copyDeadlineMs,
  copyScript,
  listingScript,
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

type CopyOutput = { target: string; listing: string };

function validate({ source, target, image }: CopyInput): string[] {
  return source && target && image && source !== target ? [] : ['volume_copy_invalid'];
}

// Copies one volume into a new, empty one Compose will adopt as the workspace's, then checks that
// both list the same entries; a copy that differs is deleted, and the source is never touched.
export function createCopy({ docker, trace }: { docker: Docker; trace: Trace }) {
  async function removeTarget(target: string) {
    await docker.command(['volume', 'rm', target]);
  }

  async function listing(volume: string, image: string) {
    return runHelper(docker, {
      image,
      mounts: [`${volume}:/v:ro`],
      script: listingScript,
      deadlineMs: copyDeadlineMs,
    });
  }

  return operation<CopyInput, CopyOutput>('Volumes.Copy', trace, async (input) => {
    const errors = validate(input);

    if (errors.length) {
      return fail(...errors);
    }

    const {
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
    } = input;

    // An empty volume of that name may exist (the plan refused a non-empty one): it is replaced so
    // the new one carries Compose's labels.
    const existing = await docker.inspect('volume', target);

    if (!existing.success) {
      return existing;
    }

    if (existing.data) {
      await removeTarget(target);
    }

    const created = await docker.command([
      'volume',
      'create',
      ...Object.entries(labels).flatMap(([name, value]) => ['--label', `${name}=${value}`]),
      target,
    ]);

    if (!created.success) {
      return created;
    }

    if (!processSucceeded(created.data)) {
      return toolFailure('docker', 'volume_copy_failed', created.data);
    }

    const copied = await runHelper(docker, {
      image,
      mounts: [`${source}:/from:ro`, `${target}:/to`],
      script: reflink ? reflinkScript : copyScript,
      deadlineMs: copyDeadlineMs,
    });

    if (!copied.success) {
      await removeTarget(target);

      return copied;
    }

    const before = await listing(source, image);
    const after = await listing(target, image);

    if (!before.success) {
      await removeTarget(target);

      return before;
    }

    if (!after.success) {
      await removeTarget(target);

      return after;
    }

    if (!before.data.trim() || before.data.trim() !== after.data.trim()) {
      await removeTarget(target);

      return fail('volume_copy_mismatch');
    }

    return succeed({ target, listing: after.data.trim() });
  });
}
