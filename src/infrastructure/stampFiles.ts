import { withFileMutex } from '@/infrastructure/localSockets.ts';

// Stamps `stamp` (an empty file only the user reads) and says true, unless it was stamped less
// than `ageMs` ago. One process at a time, under the mutex file `lock`.
export function stampUnlessYounger(stamp: string, lock: string, ageMs: number): Promise<boolean> {
  return withFileMutex(lock, async () => {
    const last = await Deno.stat(stamp).catch(notFoundAsNull);

    if (last?.mtime && Date.now() - last.mtime.getTime() < ageMs) {
      return false;
    }

    await Deno.writeTextFile(stamp, '', { mode: 0o600 });

    return true;
  });
}

function notFoundAsNull(error: unknown): null {
  if (error instanceof Deno.errors.NotFound) {
    return null;
  }

  throw error;
}
