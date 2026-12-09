import { join } from '@std/path';
import type { SlotPoolEnv } from '@/slots/pool.ts';

// ACE_SLOTS_DIR, else the user's runtime folder, else a folder of the user's own in the temp folder.
export function slotPoolDir(
  env: SlotPoolEnv = Deno.env,
  uid: (tmp: string) => number | null = ownUid,
): string {
  const override = env.get('ACE_SLOTS_DIR');

  if (override) {
    return override;
  }

  const runtime = env.get('XDG_RUNTIME_DIR');

  if (runtime) {
    return join(runtime, 'ace', 'slots');
  }

  const tmp = env.get('TMPDIR') || '/tmp';

  return join(tmp, `ace-slots-${uid(tmp)}`);
}

// The user id without the sys permission ace is not granted: the owner of a file it just made.
function ownUid(folder: string): number | null {
  const probe = join(folder, `ace-uid-${crypto.randomUUID()}`);
  const file = Deno.openSync(probe, { createNew: true, write: true });

  try {
    return file.statSync().uid;
  } finally {
    file.close();
    Deno.removeSync(probe);
  }
}
