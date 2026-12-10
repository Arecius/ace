import { isAbsolute, join } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';

// A known toolset, independent of service entrypoints, shells and users. Pull only on the
// exceptional path; a cached digest works offline and a missing image fails closed.
// The small pinned image Ace's own short-lived helper containers run.
export const helperImage =
  'alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f';

// Read the host's mount namespace, not Docker's. Device numbers alone miss bind mounts
// on the same filesystem. Use a fixed read-only shell command because Deno requires --allow-all
// for direct /proc reads; the compiled CLI deliberately has narrower permissions.
export async function cleanupMounts(folder: string): Promise<string[]> {
  try {
    const linux = Deno.build.os === 'linux';

    const table = await readHostMountTable();

    if (table === null) {
      return [folder];
    }

    const lines = table.trim().split('\n');

    if (!lines[0]) {
      return [folder];
    }

    const mounts = lines.map((line) => mountPath(line, linux));

    if (mounts.some((path) => !isAbsolute(path))) {
      return [folder];
    }

    return [...new Set(mounts.filter((path) => contains(folder, path)))].sort();
  } catch {
    return [folder];
  }
}

function mountPath(line: string, linux: boolean): string {
  if (linux) {
    const fields = line.split(' ');

    if (fields.length < 10 || fields.indexOf('-') < 6 || !/^\d+$/.test(fields[0])) {
      throw new Error('Unreadable mount table');
    }

    return fields[4].replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(parseInt(octal, 8)),
    );
  }

  // Darwin mount output has no machine-readable mode. Ambiguous or escaped entries
  // fail closed rather than guessing which host folder is mounted.
  const match = line.match(/^.+ on (\/.*) \([^\n]*\)$/);

  if (!match || line.includes('\\') || line.split(' on ').length !== 2) {
    throw new Error('Unreadable mount table');
  }

  return match[1];
}

// List exact remaining paths without following links. An unreadable directory is itself a
// remaining path; its children cannot be enumerated reliably with the host's permissions.
export async function remainingPaths(folder: string): Promise<string[]> {
  const paths: string[] = [];
  const boundaries = await cleanupMounts(folder);

  await walk(folder, paths, boundaries);

  return paths.sort();
}

async function walk(path: string, paths: string[], boundaries: string[]): Promise<void> {
  try {
    const info = await Deno.lstat(path);
    paths.push(path);

    if (info.isDirectory && !boundaries.includes(path)) {
      for await (const entry of Deno.readDir(path)) {
        await walk(join(path, entry.name), paths, boundaries);
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound) && !paths.includes(path)) {
      paths.push(path);
    }
  }
}

async function readHostMountTable(): Promise<string | null> {
  const linux = Deno.build.os === 'linux';

  if (!linux && Deno.build.os !== 'darwin') {
    return null;
  }

  const output = await new Deno.Command('/bin/sh', {
    args: ['-c', linux ? 'exec cat /proc/self/mountinfo' : 'exec /sbin/mount'],
    env: { PATH: '/usr/bin:/bin' },
    clearEnv: true,
    stdin: 'null',
    stdout: 'piped',
    stderr: 'null',
    signal: AbortSignal.timeout(5000),
  }).output();

  return output.success ? new TextDecoder().decode(output.stdout) : null;
}
