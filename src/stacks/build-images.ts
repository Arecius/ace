import { join } from '@std/path';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { claimMaintenance, maintenanceHours } from '@/stacks/build-cache.ts';
import { ensurePoolDir } from '@/tasks/slot-pool.ts';

// Every build of new inputs leaves a build tag, and nothing else ever removes one: a project whose
// images change with its source would keep an image per edit. A build is unused when no copy's
// service name points at its image any more (the build tags are its only names) and Docker last
// tagged it longer ago than the setting; reusing a build tags it again, so that time is its last use.

const budgetMs = 30000;
const batchSize = 100;

const lines = (text: string) =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

// The build tags of each image that only build tags name and that was last tagged before `before`.
function unusedBuilds(inspected: string[], repository: string, before: number): string[][] {
  return inspected.flatMap((line) => {
    const [, tagsJson, taggedJson] = line.split('\t');
    const tags = (JSON.parse(tagsJson) ?? []) as string[];
    const tagged = Date.parse(JSON.parse(taggedJson));

    // Docker reports year 1 for an image it has no tag time for: its last use is unknown.
    const unused =
      tags.length > 0 &&
      tags.every((tag) => tag.startsWith(`${repository}:`)) &&
      tagged > 0 &&
      tagged < before;

    return unused ? [tags] : [];
  });
}

// Best effort, launched alongside a build and joined before its owner exits, as the cache prune.
// Not finished when the budget ran out or Docker could not be read: what it removed stays removed
// and the next build goes on from there.
async function removeUnused(
  docker: Docker,
  repository: string,
  before: number,
): Promise<{ removed: number; finished: boolean }> {
  const deadline = Date.now() + budgetMs;

  const listed = await docker.command(
    ['image', 'ls', '--no-trunc', '--format', '{{.ID}}\t{{.Tag}}', repository],
    deadline,
  );

  if (!listed.success || !processSucceeded(listed.data)) {
    return { removed: 0, finished: false };
  }

  const ids = [...new Set(lines(listed.data.stdout).map((line) => line.split('\t')[0]))];
  let removed = 0;

  for (let index = 0; index < ids.length; index += batchSize) {
    const inspected = await docker.command(
      [
        'image',
        'inspect',
        '--format',
        '{{.Id}}\t{{json .RepoTags}}\t{{json .Metadata.LastTagTime}}',
        ...ids.slice(index, index + batchSize),
      ],
      deadline,
    );

    if (!inspected.success) {
      return { removed, finished: false };
    }

    // A batch with an image another process just removed fails whole; the next run reads it again.
    const builds = processSucceeded(inspected.data)
      ? unusedBuilds(lines(inspected.data.stdout), repository, before)
      : [];

    for (const tags of builds) {
      // Without --force Docker refuses an image a container uses, running or stopped.
      const untagged = await docker.command(['image', 'rm', ...tags], deadline);

      if (!untagged.success) {
        return { removed, finished: false };
      }

      removed += processSucceeded(untagged.data) ? 1 : 0;
    }
  }

  return { removed, finished: true };
}

export async function pruneBuildImages(
  docker: Docker,
  dir: string,
  repository: string,
  notice: (line: string) => void,
  now = Date.now(),
): Promise<void> {
  try {
    const hours = maintenanceHours('ACE_BUILD_IMAGE_HOURS', '6', 'image', notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePoolDir(dir))) {
      notice('[build] image prune skipped: slot folder unavailable');

      return;
    }

    const name = `build-images-${repository}`;

    if (!(await claimMaintenance(dir, name, hours))) {
      return;
    }

    const { removed, finished } = await removeUnused(docker, repository, now - hours * 3600000);

    if (removed > 0) {
      notice(`[build] removed ${removed} build${removed === 1 ? '' : 's'} unused for ${hours}h`);
    }

    if (!finished) {
      await Deno.remove(join(dir, `${name}.stamp`)).catch(() => {});
      notice('[build] image prune did not finish; the next build goes on');
    }
  } catch {
    notice('[build] image prune failed; build continues');
  }
}
