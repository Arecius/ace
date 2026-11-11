import { join } from '@std/path';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { ensurePoolDir, withFileMutex } from '@/tasks/slot-pool.ts';

// Best effort, launched alongside a build and joined before its owner exits. There is no detached
// process. A short deadline bounds Docker/cache contention; maintenance never delays build start.
export async function pruneBuildCache(
  docker: Docker,
  dir: string,
  notice: (line: string) => void,
): Promise<void> {
  try {
    const value = Deno.env.get('ACE_BUILD_CACHE_HOURS') ?? '24';
    const hours = Number(value);

    if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(hours) || hours < 0) {
      notice(
        '[build] ACE_BUILD_CACHE_HOURS must be a finite number of hours at least zero; cache prune skipped',
      );

      return;
    }

    if (hours === 0) {
      return;
    }

    if (!(await ensurePoolDir(dir))) {
      notice('[build] cache prune skipped: slot folder unavailable');

      return;
    }

    const stamp = join(dir, 'build-cache.stamp');

    const due = await withFileMutex(join(dir, 'build-cache.lock'), async () => {
      const last = await Deno.stat(stamp).catch((error) => {
        if (error instanceof Deno.errors.NotFound) {
          return null;
        }

        throw error;
      });

      if (last?.mtime && Date.now() - last.mtime.getTime() < (hours * 3600000) / 4) {
        return false;
      }

      // Stamp attempts, including failures, so an unavailable daemon cannot cause a prune storm.
      await Deno.writeTextFile(stamp, '', { mode: 0o600 });

      return true;
    });

    if (due) {
      notice(`[build] cache prune: removing BuildKit entries unused for ${hours}h`);

      const result = await docker.command(
        ['builder', 'prune', '--filter', `until=${hours}h`, '-f'],
        Date.now() + 1000,
      );

      if (!result.success || !processSucceeded(result.data)) {
        notice('[build] cache prune did not finish successfully; build continues');
      }
    }
  } catch {
    notice('[build] cache prune failed; build continues');
  }
}
