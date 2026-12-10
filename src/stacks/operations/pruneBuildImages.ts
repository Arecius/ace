import { FetchImageTagTimes } from '@/docker/operations/fetchImageTagTimes.ts';
import { ListImageIds } from '@/docker/operations/listImageIds.ts';
import { RemoveImages } from '@/docker/operations/removeImages.ts';
import { recordChange } from '@/core/changes.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/docker.ts';
import { processSucceeded } from '@/infrastructure/process/request.ts';
import { stampUnlessYounger } from '@/infrastructure/stampFiles.ts';
import { ensurePrivateFolder } from '@/infrastructure/privateFolder.ts';
import {
  maintenanceFiles,
  maintenanceHours,
  maintenanceIntervalMs,
} from '@/stacks/lib/maintenance.ts';

export type PruneBuildImagesInput = {
  docker: Docker;
  // The machine's pool folder, where the maintenance stamp is kept.
  dir: string;
  // The project's build cache repository.
  repository: string;
  notice: NoticeSink;
  now?: number;
};

// Every build of new inputs leaves a build tag, and nothing else ever removes one: a project whose
// images change with its source would keep an image per edit. A build is unused when no copy's
// service name points at its image any more (the build tags are its only names) and Docker last
// tagged it longer ago than the setting; reusing a build tags it again, so that time is its last use.

const budgetMs = 30000;
const batchSize = 100;
// This many new images of one service inside the setting's hours is said.
const churnBuilds = 10;

/**
 * Stacks.PruneBuildImages: removes the build tags of the project's builds unused for longer than
 * ACE_BUILD_IMAGE_HOURS (6 by default, 0 disables it), at most once per quarter of that time
 * across every Ace process of the user, and says which services got many new images in that time.
 * Best effort, launched alongside a build and joined before its owner exits, as the cache prune.
 *
 * @returns Nothing. It never rejects: an invalid setting, a skipped, unfinished or failed removal
 *   is said as a notice and the build goes on.
 */
export const PruneBuildImages = operation({
  name: 'Stacks.PruneBuildImages',
  context: ({ repository }: PruneBuildImagesInput) => ({ repository }),
  process,
});

async function process(input: PruneBuildImagesInput): Promise<void> {
  const { docker, dir, repository, notice, now = Date.now() } = input;

  try {
    const hours = settingHours(notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePrivateFolder(dir))) {
      notice({ id: 'build_image_prune_skipped' });

      return;
    }

    const { stamp, lock } = maintenanceFiles(dir, `build-images-${repository}`);

    if (!(await stampUnlessYounger(stamp, lock, maintenanceIntervalMs(hours)))) {
      return;
    }

    const { removed, finished, recent } = await removeUnused(
      docker,
      repository,
      now - hours * 3600000,
    );

    for (const [service, count] of recent) {
      if (count >= churnBuilds) {
        notice({ id: 'build_image_churn', count, service, hours });
      }
    }

    if (removed > 0) {
      notice({ id: 'build_images_removed', count: removed, hours });
      recordChange('buildImagesRemoved', { count: removed, unusedForHours: hours });
    }

    if (!finished) {
      await Deno.remove(stamp).catch(() => {});
      notice({ id: 'build_image_prune_unfinished' });
    }
  } catch {
    notice({ id: 'build_image_prune_failed' });
  }
}

// The setting's hours; null when it disables the removal or is invalid, which is said.
function settingHours(notice: NoticeSink): number | null {
  const hours = maintenanceHours(Deno.env.get('ACE_BUILD_IMAGE_HOURS') ?? '6');

  if (hours === 'invalid') {
    notice({
      id: 'build_maintenance_setting_invalid',
      variable: 'ACE_BUILD_IMAGE_HOURS',
      label: 'image',
    });

    return null;
  }

  return hours;
}

// Only build tags name it and it was last tagged before `before`. Docker reports year 1 for an
// image it has no tag time for: its last use is unknown.
const unused = (
  { tags, tagged }: { tags: string[]; tagged: number },
  repository: string,
  before: number,
) =>
  tags.length > 0 &&
  tags.every((tag) => tag.startsWith(`${repository}:`)) &&
  tagged > 0 &&
  tagged < before;

// Best effort, launched alongside a build and joined before its owner exits, as the cache prune.
// Not finished when the budget ran out or Docker could not be read: what it removed stays removed
// and the next build goes on from there.
async function removeUnused(
  docker: Docker,
  repository: string,
  before: number,
): Promise<{ removed: number; finished: boolean; recent: Map<string, number> }> {
  const deadline = Date.now() + budgetMs;

  const listed = await ListImageIds.execute({
    docker,
    selection: { repository },
    bestEffort: true,
    deadline,
  });

  if (!listed || !processSucceeded(listed.outcome)) {
    return { removed: 0, finished: false, recent: new Map() };
  }

  const ids = [...new Set(listed.ids)];
  // How many images each service got since `before`: an image made again and again changes with
  // the files it copies.
  const recent = new Map<string, number>();
  let removed = 0;

  for (let index = 0; index < ids.length; index += batchSize) {
    const builds = await FetchImageTagTimes.execute({
      docker,
      ids: ids.slice(index, index + batchSize),
      bestEffort: true,
      deadline,
    });

    if (!builds) {
      return { removed, finished: false, recent };
    }

    for (const { labels, created } of builds) {
      const service = labels['com.docker.compose.service'] ?? '';

      if (service && created >= before) {
        recent.set(service, (recent.get(service) ?? 0) + 1);
      }
    }

    for (const { tags } of builds.filter((build) => unused(build, repository, before))) {
      // Without --force Docker refuses an image a container uses, running or stopped.
      const untagged = await RemoveImages.execute({
        docker,
        ids: tags,
        output: 'outcome',
        bestEffort: true,
        deadline,
      });

      if (!untagged) {
        return { removed, finished: false, recent };
      }

      removed += processSucceeded(untagged) ? 1 : 0;
    }
  }

  return { removed, finished: true, recent };
}
