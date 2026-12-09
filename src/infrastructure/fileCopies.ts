// Copying and linking a file into place without overwriting what is there.
import { dirname, relative } from '@std/path';
import { lstat } from '@/infrastructure/paths.ts';

// Copies a file unless something is already at the destination; says whether it copied.
export async function copyIfMissing(from: string, to: string): Promise<boolean> {
  if (await lstat(to)) {
    return false;
  }

  await Deno.mkdir(dirname(to), { recursive: true });
  await Deno.copyFile(from, to);

  return true;
}

// Links to a file unless something is already at the destination, or copies it where the system
// makes no symbolic links; says which it did.
export async function linkIfMissing(from: string, to: string): Promise<'linked' | 'copied' | null> {
  if (await lstat(to)) {
    return null;
  }

  await Deno.mkdir(dirname(to), { recursive: true });

  try {
    await Deno.symlink(linkTarget(from, to), to, { type: 'file' });
  } catch (error) {
    if (!linkRefused(error)) {
      throw error;
    }

    await Deno.copyFile(from, to);

    return 'copied';
  }

  return 'linked';
}

// Relative, so the link holds when the project and its workspaces move together.
export function linkTarget(source: string, destination: string): string {
  return relative(dirname(destination), source);
}

// The refusals of a system or filesystem that makes no symbolic links: Windows without the
// privilege for them, FAT, some network shares.
export function linkRefused(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;

  return (
    error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotSupported ||
    ['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code as string)
  );
}

// Whether two files hold the same bytes; false when either is missing.
export async function sameBytes(left: string, right: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([Deno.readFile(left), Deno.readFile(right)]);

    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return false;
    }

    throw error;
  }
}
