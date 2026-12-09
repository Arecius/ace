import { join } from '@std/path';
import type { SlotAmount } from '@/slots/pool.ts';

const holderName = /^h-([0-9a-f]{8})-([0-9a-z]+)-([0-9a-z]+)\.sock$/;
const bindingName = /^b-[0-9a-f]{8}\.sock$/;
const lockName = /^l-([0-9a-f]{8})\.lock$/;

// What a holder's file name says: its id, and what it holds in units; null for a file that is not
// a holder.
export function holderByName(name: string): (SlotAmount & { id: string }) | null {
  const match = holderName.exec(name);

  return match
    ? { id: match[1], cpus: parseInt(match[2], 36), memoryBytes: parseInt(match[3], 36) }
    : null;
}

export function isBindingName(name: string): boolean {
  return bindingName.test(name);
}

// The id of the holder whose lock file this is; null for any other file.
export function lockOwnerId(name: string): string | null {
  return lockName.exec(name)?.[1] ?? null;
}

// The lock a holder holds for as long as it holds its slots. It is not a socket, so its name
// takes nothing from the socket path's limit.
export function holderLock(dir: string, id: string): string {
  return join(dir, `l-${id}.lock`);
}

// Every id has the same length, so the paths of one holder are as long as those of any other.
export function holderPaths(dir: string, units: SlotAmount, id = '00000000') {
  return {
    binding: join(dir, `b-${id}.sock`),
    holder: join(dir, `h-${id}-${units.cpus.toString(36)}-${units.memoryBytes.toString(36)}.sock`),
    lock: holderLock(dir, id),
  };
}
