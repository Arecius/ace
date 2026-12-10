import { operation, reject } from '@/core/operation.ts';
import { ownUid } from '@/infrastructure/ownUid.ts';

export type EnsureProxyDirInput = {
  dir: string;
  // Who the user is, told by the owner of a file made in a folder; tests stand in another user.
  uid?: (at: string) => number | null;
};

/**
 * Stacks.EnsureProxyDir: makes the folder for the proxy's runtime files and proves it is the
 * user's own: a real folder (never a symlink), owned by the user and closed to everyone else. A
 * folder in a shared temp folder that another user made first is refused, and a loose mode on the
 * user's own is tightened.
 *
 * @returns The folder.
 * @error `proxy_dir_untrusted`: the folder is a symlink, not a folder, another user's, or its mode
 *   cannot be closed to the others.
 */
export const EnsureProxyDir = operation({
  name: 'Stacks.EnsureProxyDir',
  context: ({ dir }: EnsureProxyDirInput) => ({ dir }),
  validate,
  process,
});

// The proof needs the folder to exist and its mode closed, so the folder is made and tightened
// here, in the order the checks need it.
async function validate(input: EnsureProxyDirInput): Promise<void> {
  const { dir, uid = ownUid } = input;

  await Deno.mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
    // Something is there already; whether it is a folder Ace may use is decided below.
    if (!(error instanceof Deno.errors.AlreadyExists)) {
      throw error;
    }
  });

  const stat = await Deno.lstat(dir);

  if (stat.isSymlink || !stat.isDirectory) {
    reject('proxy_dir_untrusted');
  }

  const expected = folderOwner(dir, uid);

  if (stat.uid !== null && expected !== null && stat.uid !== expected) {
    reject('proxy_dir_untrusted');
  }

  if (!closedToOthers(stat.mode)) {
    await Deno.chmod(dir, 0o700);

    if (!closedToOthers((await Deno.lstat(dir)).mode)) {
      reject('proxy_dir_untrusted');
    }
  }
}

function process({ dir }: EnsureProxyDirInput): string {
  return dir;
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
