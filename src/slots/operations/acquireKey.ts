import { join } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import {
  answerConnections,
  fitsSocketPath,
  isListening,
  pause,
  withFileMutex,
} from '@/infrastructure/localSockets.ts';
import { ensurePrivateFolder } from '@/infrastructure/privateFolder.ts';
import { type SlotOwner, socketPathTooLong } from '@/slots/pool.ts';
import { askOwner } from '@/slots/queries/owner.ts';

type AcquireKeyInput = {
  // The pool's folder.
  dir: string;
  // What the keys name: their holders share a folder of this name in the pool.
  kind: string;
  // A hash: its first 16 characters name its holder.
  key: string;
  owner: SlotOwner;
  signal?: AbortSignal;
  // Called once, the first time the key is found held, with who holds it; null when the holder is
  // too busy to say.
  onWait: (other: SlotOwner | null) => void;
};

type Loaded = { path: string; mutex: string };

type Attempt = { listener: Deno.UnixListener; socket: number | null } | { other: SlotOwner | null };

const lockPollMs = 500;

/**
 * Slots.AcquireKey: waits until no other process holds this key, then holds it. A key is held by a
 * socket that answers who holds it, bound under a short-lived mutex so two processes never both
 * take a stale one's place. A holder is stale only when its socket is gone or refuses through every
 * retry: one that is slow to answer is alive, however long it takes, and is waited for until the
 * signal ends the wait.
 *
 * @returns What releases the key; hold it for as long as the key is needed.
 * @error `slot_pool_unusable`: the folder of the keys cannot be used.
 * @error `slot_pool_unusable:path_too_long`: the key's socket path does not fit.
 * @error `operation_cancelled`: the signal ended the wait before the key was held.
 */
export const AcquireKey = operation({
  name: 'Slots.AcquireKey',
  validate,
  process,
});

async function validate({ dir, kind, key }: AcquireKeyInput): Promise<Loaded> {
  const folder = join(dir, kind);

  if (!(await ensurePrivateFolder(folder))) {
    return reject('slot_pool_unusable');
  }

  // A socket path holds 103 bytes on macOS: the first 16 characters of the key name its holder, as
  // the whole key would not fit under a temp folder as long as macOS's own.
  const path = join(folder, `${key.slice(0, 16)}.sock`);

  if (!fitsSocketPath(path)) {
    return reject(socketPathTooLong);
  }

  return { path, mutex: join(folder, `${kind}.lock`) };
}

async function process(input: AcquireKeyInput, loaded: Loaded): Promise<() => Promise<void>> {
  const { owner, signal, onWait } = input;
  const { path, mutex } = loaded;
  let told = false;

  while (!signal?.aborted) {
    const attempt = await withFileMutex<Attempt>(mutex, () => claimOrAsk(path));

    if ('listener' in attempt) {
      return answerConnections(
        attempt.listener,
        `${JSON.stringify({ owner, pid: Deno.pid })}\n`,
        () => withFileMutex(mutex, () => removeOwnSocket(path, attempt.socket)).catch(() => {}),
      );
    }

    if (!told) {
      told = true;
      onWait(attempt.other);
    }

    await pause(lockPollMs, signal);
  }

  return reject('operation_cancelled');
}

// Takes the key's place when its socket is gone or refuses for good; otherwise says who holds the
// key, or null when the holder is too busy to say.
async function claimOrAsk(path: string): Promise<Attempt> {
  if (await isListening(path)) {
    return { other: (await askOwner(path)).owner };
  }

  await Deno.remove(path).catch(() => {});

  const listener = Deno.listen({ transport: 'unix', path });

  return { listener, socket: await socketFile(path) };
}

async function socketFile(path: string): Promise<number | null> {
  return (await Deno.lstat(path).catch(() => null))?.ino ?? null;
}

// A holder that refused for good while alive may have had its place taken; its release must not
// remove the socket of the one that took it.
async function removeOwnSocket(path: string, socket: number | null): Promise<void> {
  if (socket !== null && (await socketFile(path)) === socket) {
    await Deno.remove(path).catch(() => {});
  }
}
