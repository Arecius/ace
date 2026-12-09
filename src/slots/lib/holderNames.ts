import { join } from '@std/path';
import type { SlotAmount } from '@/slots/pool.ts';

const holderName = /^h-[0-9a-f]{8}-([0-9a-z]+)-([0-9a-z]+)\.sock$/;
const bindingName = /^b-[0-9a-f]{8}\.sock$/;

// What a holder's file name says it holds, in units; null for a file that is not a holder.
export function heldByName(name: string): SlotAmount | null {
  const match = holderName.exec(name);

  return match ? { cpus: parseInt(match[1], 36), memoryBytes: parseInt(match[2], 36) } : null;
}

export function isBindingName(name: string): boolean {
  return bindingName.test(name);
}

// Every id has the same length, so the paths of one holder are as long as those of any other.
export function holderPaths(dir: string, units: SlotAmount, id = '00000000') {
  return {
    binding: join(dir, `b-${id}.sock`),
    holder: join(dir, `h-${id}-${units.cpus.toString(36)}-${units.memoryBytes.toString(36)}.sock`),
  };
}
