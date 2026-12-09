import { join } from '@std/path';
import { operation, reject } from '@/core/operation.ts';
import { onSystemError } from '@/core/systemError.ts';
import {
  answerConnections,
  fitsSocketPath,
  isListening,
  pause,
  withFileMutex,
} from '@/infrastructure/localSockets.ts';
import { ensurePrivateFolder } from '@/infrastructure/privateFolder.ts';
import { holderByName, holderPaths, isBindingName, lockOwnerId } from '@/slots/lib/holderNames.ts';
import { fits, fromUnits, sameAmount, sumAmounts, toUnits } from '@/slots/lib/units.ts';
import {
  type SlotAmount,
  type SlotLease,
  type SlotOwner,
  socketPathTooLong,
  type SlotRequest,
} from '@/slots/pool.ts';
import { readHolders } from '@/slots/queries/holders.ts';
import { liveHolders } from '@/slots/queries/liveHolders.ts';

// The pool folder and what is asked of it.
export type AcquireInput = SlotRequest & { dir: string };

type Loaded = { wanted: SlotAmount; limit: SlotAmount; budgetsMemory: boolean; waits: boolean };

const defaultPollMs = 250;

/**
 * Slots.Acquire: takes cpus (and memory) from the machine's pool, waiting while the others hold
 * too much of the capacity. The lease is a socket in the pool folder that answers who holds it,
 * until it is released or its process ends.
 *
 * @returns The lease: how long it waited, and what releases it.
 * @error `slot_request_invalid`: the cpus asked or the capacity are not above zero, or the memory
 *   asked is below zero.
 * @error `slot_request_exceeds_capacity`: a request that waits asks for more than the capacity.
 * @error `slot_pool_unusable`: the pool's folder cannot be made, read or listened in, or is open
 *   to others; with `reason: path_too_long`, its socket paths do not fit.
 * @error `slot_wait_cancelled`: the signal ended the request before it held the slots.
 */
export const Acquire = operation({
  name: 'Slots.Acquire',
  validate,
  process,
});

async function validate(request: AcquireInput): Promise<Loaded> {
  const { dir, capacity } = request;
  const waits = request.wait ?? true;
  const memoryBytes = request.memoryBytes ?? 0;

  if (!(request.cpus > 0) || !(memoryBytes >= 0) || !(capacity.cpus > 0)) {
    return reject('slot_request_invalid');
  }

  const wanted = toUnits({ cpus: request.cpus, memoryBytes });
  const limit = toUnits({ cpus: capacity.cpus, memoryBytes: capacity.memoryBytes ?? 0 });
  const budgetsMemory = capacity.memoryBytes !== undefined;

  if (
    waits &&
    (wanted.cpus > limit.cpus || (budgetsMemory && wanted.memoryBytes > limit.memoryBytes))
  ) {
    return reject('slot_request_exceeds_capacity');
  }

  const { binding, holder } = holderPaths(dir, wanted);

  // A socket cannot bind a longer path, and the bind would fail without saying why.
  if (!fitsSocketPath(binding) || !fitsSocketPath(holder)) {
    return reject(socketPathTooLong);
  }

  // A folder others can enter could hold their holders, which would count against this user.
  if (!(await ensurePrivateFolder(dir))) {
    return reject('slot_pool_unusable');
  }

  return { wanted, limit, budgetsMemory, waits };
}

async function process(request: AcquireInput, loaded: Loaded): Promise<SlotLease> {
  const { dir, signal, onWait, owner } = request;
  const { wanted, limit, budgetsMemory, waits } = loaded;
  const started = performance.now();
  let reported: SlotAmount | undefined;

  while (!signal?.aborted) {
    const attempt = await withFileMutex(join(dir, 'pool.lock'), async () => {
      // The mutex cannot be left while it is awaited, so a cancel that came meanwhile wins here.
      if (signal?.aborted) {
        return { granted: false as const, cancelled: true as const };
      }

      await removeLeftovers(dir);
      const held = sumAmounts(await liveHolders(dir));

      return !waits || fits(held, wanted, limit, budgetsMemory)
        ? { granted: true as const, release: await addHolder(dir, wanted, owner) }
        : { granted: false as const, held };
    }).catch(onSystemError(undefined));

    // The pool folder could not be read or a holder could not listen in it.
    if (!attempt) {
      return reject('slot_pool_unusable');
    }

    if (attempt.granted) {
      const waitedMs = reported ? Math.round(performance.now() - started) : 0;

      return { waitedMs, release: attempt.release };
    }

    if ('cancelled' in attempt) {
      break;
    }

    if (!reported || !sameAmount(reported, attempt.held)) {
      reported = attempt.held;

      if (onWait) {
        onWait(fromUnits(attempt.held), await readHolders(dir).catch(() => []));
      }
    }

    await pause(request.pollMs ?? defaultPollMs, signal);
  }

  return reject('slot_wait_cancelled');
}

async function removeStale(path: string): Promise<void> {
  await Deno.remove(path).catch(() => {});
}

// A holder binds under a name readers ignore and takes its counted name only once it listens, so no
// reader can find it refused between the two and remove it as stale. It locks its lock file before
// that, so no reader finds a counted holder whose lock is free while it lives.
async function addHolder(
  dir: string,
  units: SlotAmount,
  owner: SlotOwner | undefined,
): Promise<SlotLease['release']> {
  const { binding, holder, lock } = holderPaths(dir, units, crypto.randomUUID().slice(0, 8));
  const lockFile = await Deno.open(lock, { write: true, createNew: true, mode: 0o600 });
  let listener: Deno.Listener | null = null;

  try {
    await lockFile.lock(true);
    listener = Deno.listen({ transport: 'unix', path: binding });
    await Deno.rename(binding, holder);
  } catch (error) {
    listener?.close();
    await removeStale(binding);
    lockFile.close();
    await removeStale(lock);
    throw error;
  }

  const answer = `${JSON.stringify({ owner: owner ?? null, pid: Deno.pid })}\n`;

  return answerConnections(listener, answer, async () => {
    await removeStale(holder);
    await removeStale(lock);
    lockFile.close();
  });
}

// Under the pool mutex nobody is binding, so a binding left behind is one whose holder crashed,
// and a lock file with no holder socket is one whose holder crashed or let go before it was named.
async function removeLeftovers(dir: string): Promise<void> {
  const names = await Array.fromAsync(Deno.readDir(dir), ({ name }) => name);
  const holderIds = new Set(names.flatMap((name) => holderByName(name)?.id ?? []));

  for (const name of names) {
    const path = join(dir, name);
    const lockOwner = lockOwnerId(name);

    if (isBindingName(name) && !(await isListening(path))) {
      await removeStale(path);
    } else if (lockOwner !== null && !holderIds.has(lockOwner)) {
      await removeStale(path);
    }
  }
}
