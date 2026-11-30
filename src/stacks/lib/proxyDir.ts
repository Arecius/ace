import { join } from '@std/path';
import { reject } from '@/core/operation.ts';

type ProxyDirEnv = { get(name: string): string | undefined };

// The user id without the sys permission Ace is not granted: the owner of a file it just made.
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

// ACE_PROXY_DIR, else the user's runtime folder, else a folder of the user's own in the temp
// folder. Keeps proxy runtime files (lock, Caddyfile, exported public CA) out of HOME.
export function proxyRuntimeDir(
  env: ProxyDirEnv = Deno.env,
  uid: (tmp: string) => number | null = ownUid,
): string {
  const override = env.get('ACE_PROXY_DIR');

  if (override) {
    return override;
  }

  const runtime = env.get('XDG_RUNTIME_DIR');

  if (runtime) {
    return join(runtime, 'ace', 'proxy');
  }

  const tmp = env.get('TMPDIR') || '/tmp';

  return join(tmp, `ace-proxy-${uid(tmp)}`);
}

// The owner of a folder Ace may write in, or null when it cannot tell (no probe file, no owner).
function folderOwner(folder: string, uid: (at: string) => number | null): number | null {
  try {
    return uid(folder);
  } catch (error) {
    if (error instanceof Deno.errors.PermissionDenied || error instanceof Deno.errors.NotFound) {
      return reject('proxy_dir_untrusted');
    }

    throw error;
  }
}

// Whether a file mode gives nothing to the group and others (its low six bits are zero); a system
// with no modes has nothing to close.
function closedToOthers(mode: number | null): boolean {
  return mode === null || mode % 0o100 === 0;
}

// Makes the folder for the proxy's runtime files and proves it is the user's own: a real folder
// (never a symlink), owned by the user and closed to everyone else. A folder in a shared temp
// folder that another user made first is refused, and a loose mode on the user's own is tightened.
// Rejects with `proxy_dir_untrusted`.
export async function ensureSecureProxyDir(
  dir: string,
  uid: (at: string) => number | null = ownUid,
): Promise<string> {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
    // Something is there already; whether it is a folder Ace may use is decided below.
    if (!(error instanceof Deno.errors.AlreadyExists)) {
      throw error;
    }
  });

  const stat = await Deno.lstat(dir);

  if (stat.isSymlink || !stat.isDirectory) {
    return reject('proxy_dir_untrusted');
  }

  const expected = folderOwner(dir, uid);

  if (stat.uid !== null && expected !== null && stat.uid !== expected) {
    return reject('proxy_dir_untrusted');
  }

  if (!closedToOthers(stat.mode)) {
    await Deno.chmod(dir, 0o700);

    if (!closedToOthers((await Deno.lstat(dir)).mode)) {
      return reject('proxy_dir_untrusted');
    }
  }

  return dir;
}
