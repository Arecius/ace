import { basename, dirname, resolve } from '@std/path';

// Whether the path has the shape of a run owner's socket: its name, in the slot folder.
export function ownerPath(path: string, folder: string): boolean {
  return /^r-[0-9a-f]{8}\.sock$/.test(basename(path)) && resolve(dirname(path)) === resolve(folder);
}
