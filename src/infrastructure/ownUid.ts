import { join } from '@std/path';

// The user id without the sys permission Ace is not granted: the owner of a file it just made in
// `folder`.
export function ownUid(folder: string): number | null {
  const probe = join(folder, `ace-uid-${crypto.randomUUID()}`);
  const file = Deno.openSync(probe, { createNew: true, write: true });

  try {
    return file.statSync().uid;
  } finally {
    file.close();
    Deno.removeSync(probe);
  }
}
