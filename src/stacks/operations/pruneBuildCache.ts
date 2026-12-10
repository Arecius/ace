import { PruneBuildCache as PruneDockerBuildCache } from '@/docker/operations/pruneBuildCache.ts';
import { recordChange, updateChange } from '@/core/changes.ts';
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

export type PruneBuildCacheInput = {
  docker: Docker;
  // The machine's pool folder, where the maintenance stamp is kept.
  dir: string;
  notice: NoticeSink;
};

const budgetMs = 30000;

/**
 * Stacks.PruneBuildCache: removes the build cache entries unused for longer than
 * ACE_BUILD_CACHE_HOURS (24 by default, 0 disables it), at most once per quarter of that time
 * across every Ace process of the user. Best effort, launched alongside a build and joined before
 * its owner exits. There is no detached process and maintenance never delays build start. The
 * deadline has to cover a whole prune: with one second, every prune of a 100 GB cache (7 s) was
 * reported unfinished and entries unused for days stayed.
 *
 * @returns Nothing. It never rejects: an invalid setting, a skipped, unfinished or failed prune is
 *   said as a notice and the build goes on.
 */
export const PruneBuildCache = operation({
  name: 'Stacks.PruneBuildCache',
  process,
});

async function process({ docker, dir, notice }: PruneBuildCacheInput): Promise<void> {
  try {
    const hours = settingHours(notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePrivateFolder(dir))) {
      notice({ id: 'build_cache_prune_skipped' });

      return;
    }

    const { stamp, lock } = maintenanceFiles(dir, 'build-cache');

    if (await stampUnlessYounger(stamp, lock, maintenanceIntervalMs(hours))) {
      notice({ id: 'build_cache_pruning', hours });

      const pruned = recordChange('buildCachePrunes', { unusedForHours: hours, finished: false });

      const result = await PruneDockerBuildCache.execute({
        docker,
        unusedForHours: hours,
        bestEffort: true,
        deadline: Date.now() + budgetMs,
      });

      if (!result || !processSucceeded(result)) {
        notice({ id: 'build_cache_prune_unfinished' });
      } else {
        updateChange('buildCachePrunes', pruned, { finished: true });
      }
    }
  } catch {
    notice({ id: 'build_cache_prune_failed' });
  }
}

// The setting's hours; null when it disables the prune or is invalid, which is said.
function settingHours(notice: NoticeSink): number | null {
  const hours = maintenanceHours(Deno.env.get('ACE_BUILD_CACHE_HOURS') ?? '24');

  if (hours === 'invalid') {
    notice({
      id: 'build_maintenance_setting_invalid',
      variable: 'ACE_BUILD_CACHE_HOURS',
      label: 'cache',
    });

    return null;
  }

  return hours;
}
