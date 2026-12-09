import { recordChange, updateChange } from '@/core/changes.ts';
import type { NoticeSink } from '@/core/notice.ts';
import { join } from '@std/path';
import { type Docker, tryCommand } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { ensurePrivateFolder } from '@/infrastructure/privateFolder.ts';
import { withFileMutex } from '@/infrastructure/localSockets.ts';
import { missingAsNull } from '@/stacks/lib/missingAsNull.ts';

const budgetMs = 30000;

// A machine setting in hours. Null when it disables the maintenance (0) or is not a number at
// least zero, which is said once and never fails a build.
export function maintenanceHours(
  variable: string,
  fallback: string,
  label: string,
  notice: NoticeSink,
): number | null {
  const value = Deno.env.get(variable) ?? fallback;
  const hours = Number(value);

  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(hours) || hours < 0) {
    notice({ id: 'build_maintenance_setting_invalid', variable, label });

    return null;
  }

  return hours === 0 ? null : hours;
}

// True for one caller per quarter of the setting, across every Ace process of the user: the stamp
// file's time says when maintenance last started.
export function claimMaintenance(dir: string, name: string, hours: number): Promise<boolean> {
  const stamp = join(dir, `${name}.stamp`);

  return withFileMutex(join(dir, `${name}.lock`), () => stampIfDue(stamp, hours));
}

// Stamps this attempt and says it may run, unless the stamp is younger than a quarter of `hours`.
async function stampIfDue(stamp: string, hours: number): Promise<boolean> {
  const last = await Deno.stat(stamp).catch(missingAsNull);

  if (last?.mtime && Date.now() - last.mtime.getTime() < (hours * 3600000) / 4) {
    return false;
  }

  // Stamp attempts, including failures, so an unavailable daemon cannot cause a prune storm.
  await Deno.writeTextFile(stamp, '', { mode: 0o600 });

  return true;
}

// Best effort, launched alongside a build and joined before its owner exits. There is no detached
// process and maintenance never delays build start. The deadline has to cover a whole prune: with
// one second, every prune of a 100 GB cache (7 s) was reported unfinished and entries unused for
// days stayed.
export async function pruneBuildCache(
  docker: Docker,
  dir: string,
  notice: NoticeSink,
): Promise<void> {
  try {
    const hours = maintenanceHours('ACE_BUILD_CACHE_HOURS', '24', 'cache', notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePrivateFolder(dir))) {
      notice({ id: 'build_cache_prune_skipped' });

      return;
    }

    if (await claimMaintenance(dir, 'build-cache', hours)) {
      notice({ id: 'build_cache_pruning', hours });

      const pruned = recordChange('buildCachePrunes', { unusedForHours: hours, finished: false });

      const result = await tryCommand(
        docker,
        ['builder', 'prune', '--filter', `until=${hours}h`, '-f'],
        Date.now() + budgetMs,
      );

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
