import type { RejectionError } from '@/core/operation.ts';

// A socket cannot bind a path this long: the pool, or a lock kept beside it, cannot be used there.
export const socketPathTooLong: RejectionError = {
  id: 'slot_pool_unusable',
  reason: 'path_too_long',
};

// The machine-wide pool of cpu and memory that parallel task shards hold while they run, shared by
// every ace process of the user. It keeps no records: what is held is what live holders hold now.
//
// A holder is a Unix socket the holding process listens on, named for what it holds. While the
// process lives, connecting to it succeeds; once it ends, crashed or not, the system closes the
// socket and a connection is refused, so its slots are free without anyone cleaning up. A live
// holder refuses too while it is stopped or too busy to accept, so it also holds the lock on a file
// of its own beside its socket for as long as it holds its slots; the system drops that lock when
// the process ends. A reader takes a holder that refuses for gone only once nobody holds its lock,
// and then removes its files. Acquirers hold pool.lock for the moment it takes to count and add a
// holder, so two processes never both take the last slot.
//
// Cpus are counted in thousandths, so half a cpu adds up exactly; memory in bytes. Both are written
// in base 36 in the holder's name, which stays short because macOS allows socket paths of 104 bytes
// at most and its temp folder is a long path. Who holds them is too long for the name, so a holder
// answers every connection with it, as one line of JSON, and closes.

export type SlotAmount = { cpus: number; memoryBytes: number };

// Who holds slots: the Compose project of the stack (project and workspace), the task and, for a
// shard, its number and count.
export type SlotOwner = { stack: string; task: string; shard?: number; shards?: number };

export type SlotHolder = SlotAmount & { owner: SlotOwner | null; pid: number | null };

export type SlotRequest = {
  cpus: number;
  memoryBytes?: number;
  // Without a memory capacity, memory is not budgeted.
  capacity: { cpus: number; memoryBytes?: number };
  signal?: AbortSignal;
  // Called when the request starts waiting, and again whenever what the others hold changes, with
  // the holders as they answered then.
  onWait?: (held: SlotAmount, holders: SlotHolder[]) => void;
  pollMs?: number;
  owner?: SlotOwner;
  // false takes the slots at once, over the capacity if need be; they still count for the others.
  wait?: boolean;
};

export type SlotLease = {
  waitedMs: number;
  release(): Promise<void>;
};

export type SlotPoolEnv = { get(name: string): string | undefined };
