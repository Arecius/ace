import { basename, dirname, join } from '@std/path';
import { connectSocket, lockHeld } from '@/infrastructure/localSockets.ts';
import { ownerPath } from '@/runs/lib/ownerPath.ts';

// Like slot holders, a run's socket becomes unconnectable on process death, including SIGKILL.
// Its random path remains as local evidence; a missing socket is never proof of a dead owner.
// A live owner can refuse a connection too, when it is stopped or too busy to accept, so it also
// holds the lock on its record: an owner whose record is locked is never taken for an ended one.
// `folder` is the slot pool's, where owners keep their sockets.
export async function deadOwner(path: string, folder: string): Promise<boolean> {
  if (!ownerPath(path, folder)) {
    return false;
  }

  try {
    if (!(await Deno.lstat(path)).isSocket) {
      return false;
    }

    (await connectSocket(path)).close();

    return false;
  } catch (error) {
    if (!(error instanceof Deno.errors.ConnectionRefused)) {
      return false;
    }
  }

  return !(await holdsRecord(path));
}

// Whether a process still holds a record of this owner. An owner with no record, or one of an
// Ace that did not lock it, has only its socket to speak for it.
async function holdsRecord(path: string): Promise<boolean> {
  const folder = dirname(path);
  const prefix = `${basename(path)}.`;
  const records: string[] = [];

  for await (const entry of Deno.readDir(folder)) {
    if (entry.name.startsWith(prefix) && entry.name.endsWith('.json')) {
      records.push(join(folder, entry.name));
    }
  }

  for (const record of records) {
    if (await lockHeld(record)) {
      return true;
    }
  }

  return false;
}
