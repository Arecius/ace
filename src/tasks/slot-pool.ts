import { join } from '@std/path';
import { fail, type OperationResult, succeed } from '@/core/operation.ts';
import { onSystemError } from '@/core/system-error.ts';

// The machine-wide pool of cpu and memory that parallel task shards hold while they run, shared by
// every ace process of the user. It keeps no records: what is held is what live holders hold now.
//
// A holder is a Unix socket the holding process listens on, named for what it holds. While the
// process lives, connecting to it succeeds; once it ends, crashed or not, the system closes the
// socket and a connection is refused, so its slots are free without anyone cleaning up, and the
// reader that finds it refused removes the file. Deno 2.4 has only a blocking file lock, which
// cannot ask whether a lock is held without waiting for it, so the lock serves only as the pool
// mutex: acquirers hold pool.lock for the moment it takes to count and add a holder, so two
// processes never both take the last slot.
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

type SlotPoolEnv = { get(name: string): string | undefined };

const cpuUnit = 1000;
const defaultPollMs = 250;
const holderName = /^h-[0-9a-f]{8}-([0-9a-z]+)-([0-9a-z]+)\.sock$/;
const bindingName = /^b-[0-9a-f]{8}\.sock$/;
// macOS allows socket paths of 104 bytes with the closing zero byte, Linux 108.
const maxSocketPathBytes = 103;

// The user id without the sys permission ace is not granted: the owner of a file it just made.
function ownUid(folder: string): number | null {
  const probe = join(folder, `ace-uid-${crypto.randomUUID()}`);
  const file = Deno.openSync(probe, { createNew: true, write: true });

  try {
    return file.statSync().uid;
  } finally {
    file.close();
    Deno.removeSync(probe);
  }
}

// ACE_SLOTS_DIR, else the user's runtime folder, else a folder of the user's own in the temp folder.
export function slotPoolDir(
  env: SlotPoolEnv = Deno.env,
  uid: (tmp: string) => number | null = ownUid,
): string {
  const override = env.get('ACE_SLOTS_DIR');

  if (override) {
    return override;
  }

  const runtime = env.get('XDG_RUNTIME_DIR');

  if (runtime) {
    return join(runtime, 'ace', 'slots');
  }

  const tmp = env.get('TMPDIR') || '/tmp';

  return join(tmp, `ace-slots-${uid(tmp)}`);
}

const toUnits = ({ cpus, memoryBytes }: SlotAmount) => ({
  cpus: Math.round(cpus * cpuUnit),
  memoryBytes: Math.round(memoryBytes),
});

const fromUnits = ({ cpus, memoryBytes }: SlotAmount) => ({ cpus: cpus / cpuUnit, memoryBytes });

// On macOS a live holder whose accept queue is momentarily full refuses like a dead one, so a refusal
// counts as stale only once it persists after a few short pauses.
export async function isListening(path: string): Promise<boolean> {
  for (const wait of [0, 5, 20, 50]) {
    await pause(wait);

    try {
      const connection = await Deno.connect({ transport: 'unix', path });
      connection.close();

      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return false;
      }

      // Anything but a refusal or a missing file may be a live holder, so it counts as held.
      if (!(error instanceof Deno.errors.ConnectionRefused)) {
        return true;
      }
    }
  }

  return false;
}

async function removeStale(path: string): Promise<void> {
  await Deno.remove(path).catch(() => {});
}

type LiveHolder = SlotAmount & { path: string };

// The holders whose process still listens, in units; the files of the others are removed.
async function liveHolders(dir: string): Promise<LiveHolder[]> {
  let entries: Deno.DirEntry[];

  try {
    entries = await Array.fromAsync(Deno.readDir(dir));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return [];
    }

    throw error;
  }

  const holders = entries.flatMap(({ name }) => {
    const match = holderName.exec(name);

    return match
      ? [
          {
            path: join(dir, name),
            cpus: parseInt(match[1], 36),
            memoryBytes: parseInt(match[2], 36),
          },
        ]
      : [];
  });

  const live = await Promise.all(
    holders.map(async (holder) => {
      if (await isListening(holder.path)) {
        return [holder];
      }

      await removeStale(holder.path);

      return [];
    }),
  );

  return live.flat();
}

async function heldUnits(dir: string): Promise<SlotAmount> {
  return (await liveHolders(dir)).reduce<SlotAmount>(
    (sum, holder) => ({
      cpus: sum.cpus + holder.cpus,
      memoryBytes: sum.memoryBytes + holder.memoryBytes,
    }),
    { cpus: 0, memoryBytes: 0 },
  );
}

// What all live holders hold now. It never waits for a holder or for the pool mutex.
export async function readHeld(dir: string): Promise<SlotAmount> {
  return fromUnits(await heldUnits(dir));
}

const ownerReadMs = 500;

// What a holder answers when connected to: who it is, then it closes. A holder that does not
// answer in time, or answers something else, is still counted, without an owner.
export async function askOwner(path: string): Promise<Pick<SlotHolder, 'owner' | 'pid'>> {
  const unknown = { owner: null, pid: null };
  let connection: Deno.UnixConn;

  try {
    connection = await Deno.connect({ transport: 'unix', path });
  } catch {
    return unknown;
  }

  const timer = setTimeout(() => connection.close(), ownerReadMs);

  try {
    const text = await new Response(connection.readable).text();
    const answer = JSON.parse(text);
    const owner = answer?.owner;

    return {
      owner:
        owner && typeof owner.stack === 'string' && typeof owner.task === 'string' ? owner : null,
      pid: typeof answer?.pid === 'number' ? answer.pid : null,
    };
  } catch {
    return unknown;
  } finally {
    clearTimeout(timer);
  }
}

// The live holders and who each is. Like readHeld, it never waits for the pool mutex.
export async function readHolders(dir: string): Promise<SlotHolder[]> {
  const holders = await liveHolders(dir);

  return Promise.all(
    holders.map(async ({ path, ...units }) => ({
      ...fromUnits(units),
      ...(await askOwner(path)),
    })),
  );
}

export async function ensurePoolDir(dir: string): Promise<boolean> {
  try {
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await Deno.lstat(dir);

    // A folder others can enter could hold their holders, which would count against this user. No
    // group or other permission bit means the mode is a multiple of 0o100.
    return info.isDirectory && (info.mode === null || info.mode % 0o100 === 0);
  } catch {
    return false;
  }
}

// Holds a lock file for the moment `work` takes; the system drops it when the process ends.
export async function withFileMutex<T>(path: string, work: () => Promise<T>): Promise<T> {
  const mutex = await Deno.open(path, {
    read: true,
    write: true,
    create: true,
    mode: 0o600,
  });

  try {
    await mutex.lock(true);

    return await work();
  } finally {
    mutex.close();
  }
}

// Every id has the same length, so the paths of one holder are as long as those of any other.
function holderPaths(dir: string, units: SlotAmount, id = '00000000') {
  return {
    binding: join(dir, `b-${id}.sock`),
    holder: join(dir, `h-${id}-${units.cpus.toString(36)}-${units.memoryBytes.toString(36)}.sock`),
  };
}

export const fitsSocketPath = (path: string) =>
  new TextEncoder().encode(path).length <= maxSocketPathBytes;

// A holder binds under a name readers ignore and takes its counted name only once it listens, so no
// reader can find it refused between the two and remove it as stale.
async function addHolder(
  dir: string,
  units: SlotAmount,
  owner: SlotOwner | undefined,
): Promise<SlotLease['release']> {
  const { binding, holder } = holderPaths(dir, units, crypto.randomUUID().slice(0, 8));

  const listener = Deno.listen({ transport: 'unix', path: binding });

  try {
    await Deno.rename(binding, holder);
  } catch (error) {
    listener.close();
    await removeStale(binding);
    throw error;
  }

  const answer = `${JSON.stringify({ owner: owner ?? null, pid: Deno.pid })}\n`;

  return answerConnections(listener, answer, () => removeStale(holder));
}

// Answers every connection to a listening socket with one line and closes it, until released. The
// listener never keeps the process alive by itself.
export function answerConnections(
  listener: Deno.Listener,
  line: string,
  afterClose: () => Promise<void>,
): () => Promise<void> {
  let released = false;
  const answer = new TextEncoder().encode(line);

  // A prober that only checks the holder lives has hung up already; its write fails, harmlessly.
  const tell = async (connection: Deno.Conn) => {
    try {
      await connection.write(answer);
    } catch {
      // Nobody is reading.
    } finally {
      try {
        connection.close();
      } catch {
        // Already closed.
      }
    }
  };

  listener.unref();
  // A failed accept (macOS fails one for a prober that already hung up) must not end the loop:
  // leaving it would close the listener, and readers would remove the live holder as stale.
  (async () => {
    while (!released) {
      try {
        tell(await listener.accept());
      } catch (error) {
        if (released || error instanceof Deno.errors.BadResource) {
          return;
        }
      }
    }
  })();

  return async () => {
    if (released) {
      return;
    }

    released = true;
    listener.close();
    await afterClose();
  };
}

// Under the pool mutex nobody is binding, so a binding left behind is one whose holder crashed.
async function removeStaleBindings(dir: string): Promise<void> {
  for await (const { name } of Deno.readDir(dir)) {
    const path = join(dir, name);

    if (bindingName.test(name) && !(await isListening(path))) {
      await removeStale(path);
    }
  }
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();

      return;
    }

    let timer = 0;

    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };

    timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done);
  });
}

const sameAmount = (a: SlotAmount, b: SlotAmount) =>
  a.cpus === b.cpus && a.memoryBytes === b.memoryBytes;

// Takes cpus (and memory) from the pool, waiting while the others hold too much of the capacity.
export async function acquireSlots(
  dir: string,
  request: SlotRequest,
): Promise<OperationResult<SlotLease>> {
  const { capacity, signal, onWait, owner } = request;
  const waits = request.wait ?? true;
  const memoryBytes = request.memoryBytes ?? 0;

  if (!(request.cpus > 0) || !(memoryBytes >= 0) || !(capacity.cpus > 0)) {
    return fail('slot_request_invalid');
  }

  const wanted = toUnits({ cpus: request.cpus, memoryBytes });
  const limit = toUnits({ cpus: capacity.cpus, memoryBytes: capacity.memoryBytes ?? 0 });
  const budgetsMemory = capacity.memoryBytes !== undefined;

  if (
    waits &&
    (wanted.cpus > limit.cpus || (budgetsMemory && wanted.memoryBytes > limit.memoryBytes))
  ) {
    return fail('slot_request_exceeds_capacity');
  }

  const { binding, holder } = holderPaths(dir, wanted);

  // A socket cannot bind a longer path, and the bind would fail without saying why.
  if (!fitsSocketPath(binding) || !fitsSocketPath(holder)) {
    return fail('slot_pool_unusable:path_too_long');
  }

  if (!(await ensurePoolDir(dir))) {
    return fail('slot_pool_unusable');
  }

  const fits = (held: SlotAmount) =>
    held.cpus + wanted.cpus <= limit.cpus &&
    (!budgetsMemory || held.memoryBytes + wanted.memoryBytes <= limit.memoryBytes);

  const started = performance.now();
  let reported: SlotAmount | undefined;

  while (!signal?.aborted) {
    const attempt = await withFileMutex(join(dir, 'pool.lock'), async () => {
      // The mutex cannot be left while it is awaited, so a cancel that came meanwhile wins here.
      if (signal?.aborted) {
        return { granted: false as const, cancelled: true as const };
      }

      await removeStaleBindings(dir);
      const held = await heldUnits(dir);

      return !waits || fits(held)
        ? { granted: true as const, release: await addHolder(dir, wanted, owner) }
        : { granted: false as const, held };
    }).catch(onSystemError(undefined));

    // The pool folder could not be read or a holder could not listen in it.
    if (!attempt) {
      return fail('slot_pool_unusable');
    }

    if (attempt.granted) {
      const waitedMs = reported ? Math.round(performance.now() - started) : 0;

      return succeed({ waitedMs, release: attempt.release });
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

  return fail('slot_wait_cancelled');
}

// The share of the engine's cpus Ace's runs may hold at once, so the services beside them (their
// databases, the desktop, the engine itself) keep room.
const defaultHostShare = 0.75;

// ACE_HOST_CPUS, else three quarters of the engine's cpus, whole and at least one.
export function hostCapacity(
  engine: SlotAmount,
  env: SlotPoolEnv = Deno.env,
): OperationResult<SlotAmount> {
  const given = env.get('ACE_HOST_CPUS');

  if (given === undefined || given.trim() === '') {
    const cpus = Math.max(1, Math.floor(engine.cpus * defaultHostShare));

    return succeed({ cpus, memoryBytes: engine.memoryBytes });
  }

  const cpus = Number(given);

  return Number.isFinite(cpus) && cpus > 0
    ? succeed({ cpus, memoryBytes: engine.memoryBytes })
    : fail('host_cpus_invalid');
}
