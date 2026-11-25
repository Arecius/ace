import { attempt } from '@/core/operation.ts';
import { join } from '@std/path';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { ensurePoolDir } from '@/slots/pool.ts';
import { withFileMutex } from '@/infrastructure/local-sockets.ts';

type Notice = (line: string) => void;

const budgetMs = 30000;

// A machine setting in hours. Null when it disables the maintenance (0) or is not a number at
// least zero, which is said once and never fails a build.
export function maintenanceHours(
  variable: string,
  fallback: string,
  label: string,
  notice: Notice,
): number | null {
  const value = Deno.env.get(variable) ?? fallback;
  const hours = Number(value);

  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(hours) || hours < 0) {
    notice(
      `[build] ${variable} must be a finite number of hours at least zero; ${label} prune skipped`,
    );

    return null;
  }

  return hours === 0 ? null : hours;
}

// True for one caller per quarter of the setting, across every Ace process of the user: the stamp
// file's time says when maintenance last started.
export function claimMaintenance(dir: string, name: string, hours: number): Promise<boolean> {
  const stamp = join(dir, `${name}.stamp`);

  return withFileMutex(join(dir, `${name}.lock`), async () => {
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
}

// Best effort, launched alongside a build and joined before its owner exits. There is no detached
// process and maintenance never delays build start. The deadline has to cover a whole prune: with
// one second, every prune of a 100 GB cache (7 s) was reported unfinished and entries unused for
// days stayed.
export async function pruneBuildCache(docker: Docker, dir: string, notice: Notice): Promise<void> {
  try {
    const hours = maintenanceHours('ACE_BUILD_CACHE_HOURS', '24', 'cache', notice);

    if (hours === null) {
      return;
    }

    if (!(await ensurePoolDir(dir))) {
      notice('[build] cache prune skipped: slot folder unavailable');

      return;
    }

    if (await claimMaintenance(dir, 'build-cache', hours)) {
      notice(`[build] cache prune: removing BuildKit entries unused for ${hours}h`);

      const result = await attempt(null, () =>
        docker.command(
          ['builder', 'prune', '--filter', `until=${hours}h`, '-f'],
          Date.now() + budgetMs,
        ),
      );

      if (!result.success || !processSucceeded(result.data)) {
        notice('[build] cache prune did not finish successfully; build continues');
      }
    }
  } catch {
    notice('[build] cache prune failed; build continues');
  }
}
