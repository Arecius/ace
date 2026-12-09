// What processes of one user on one machine use to coordinate without a daemon: a lock file held
// for a moment, and Unix sockets that live exactly as long as the process that listens on them.

// macOS allows socket paths of 104 bytes with the closing zero byte, Linux 108.
const maxSocketPathBytes = 103;

// On macOS a live listener whose accept queue is momentarily full refuses like a dead one, so a
// refusal is tried again after a few short pauses and passed on only once it persists. Any other
// failure is passed on at once.
export async function connectSocket(path: string): Promise<Deno.UnixConn> {
  const waits = [0, 5, 20, 50];

  for (const [attempt, wait] of waits.entries()) {
    await pause(wait);

    try {
      return await Deno.connect({ transport: 'unix', path });
    } catch (error) {
      if (!(error instanceof Deno.errors.ConnectionRefused) || attempt === waits.length - 1) {
        throw error;
      }
    }
  }

  throw new Deno.errors.ConnectionRefused(path);
}

export async function isListening(path: string): Promise<boolean> {
  try {
    (await connectSocket(path)).close();

    return true;
  } catch (error) {
    // Anything but a refusal or a missing file may be a live holder, so it counts as held.
    return !(
      error instanceof Deno.errors.NotFound || error instanceof Deno.errors.ConnectionRefused
    );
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

export function fitsSocketPath(path: string): boolean {
  return new TextEncoder().encode(path).length <= maxSocketPathBytes;
}

// Answers every connection to a listening socket with one line and closes it, until released. The
// listener never keeps the process alive by itself.
export function answerConnections(
  listener: Deno.Listener,
  line: string,
  afterClose: () => Promise<void>,
): () => Promise<void> {
  const state: ListenerState = {
    listener,
    afterClose,
    released: new AbortController(),
    answer: new TextEncoder().encode(line),
  };

  listener.unref();
  answerLoop(state);

  return () => releaseListener(state);
}

type ListenerState = {
  listener: Deno.Listener;
  afterClose: () => Promise<void>;
  released: AbortController;
  answer: Uint8Array;
};

async function tell(state: ListenerState, connection: Deno.Conn): Promise<void> {
  try {
    await connection.write(state.answer);
  } catch {
    // Nobody is reading.
  } finally {
    try {
      connection.close();
    } catch {
      // Already closed.
    }
  }
}

function answerLoop(state: ListenerState): Promise<void> {
  return acceptEach({
    listener: state.listener,
    closing: state.released.signal,
    handle: (connection) => tell(state, connection),
  });
}

async function releaseListener(state: ListenerState): Promise<void> {
  if (state.released.signal.aborted) {
    return;
  }

  state.released.abort();
  state.listener.close();
  await state.afterClose();
}

// The failures of one connection, not of the listener: the peer left before its accept finished.
// On macOS that is EINVAL, for every peer that closed before it was accepted, as a liveness probe
// does. A flood of them is as long as the flood, so they are never counted or waited on.
const peerLeftCodes = new Set(['EINVAL', 'ECONNABORTED', 'ECONNRESET']);

function peerLeft(error: unknown): boolean {
  return (
    error instanceof Deno.errors.ConnectionAborted ||
    error instanceof Deno.errors.ConnectionReset ||
    peerLeftCodes.has(String((error as { code?: unknown } | null)?.code))
  );
}

type AcceptLoop<Connection> = {
  listener: { accept(): Promise<Connection> };
  // Aborted by whoever closes the listener: the failed accept that follows ends the loop quietly.
  closing: AbortSignal;
  handle: (connection: Connection) => void;
  // With it, this many failures of the listener in a row stop the loop and are told once; without
  // it, the loop goes on at its slowest pace.
  limit?: { failures: number; reached: (failures: number) => void };
};

// Hands every accepted connection to `handle` until the listener is closed. A failed accept never
// ends the loop by itself: only the owner closing the listener, or the optional limit, does. A
// failure of the listener itself (out of file descriptors) makes the next accept wait longer each
// time, up to a second, so it never spins.
export async function acceptEach<Connection>(loop: AcceptLoop<Connection>): Promise<void> {
  const { listener, closing, handle, limit } = loop;
  let failures = 0;

  while (!closing.aborted) {
    try {
      const connection = await listener.accept();

      failures = 0;
      handle(connection);
    } catch (error) {
      if (closing.aborted || error instanceof Deno.errors.BadResource) {
        return;
      }

      if (!peerLeft(error)) {
        failures += 1;

        if (limit && failures >= limit.failures) {
          limit.reached(failures);

          return;
        }

        await pause(Math.min(2 ** failures, 1000), closing);
      }
    }
  }
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(startPause.bind(null, ms, signal));
}

type PauseState = {
  timer: number;
  signal: AbortSignal | undefined;
  resolve: () => void;
  done: () => void;
};

function startPause(ms: number, signal: AbortSignal | undefined, resolve: () => void): void {
  if (signal?.aborted) {
    resolve();

    return;
  }

  const state: PauseState = { timer: 0, signal, resolve, done: () => {} };
  state.done = finishPause.bind(null, state);
  state.timer = setTimeout(state.done, ms);
  signal?.addEventListener('abort', state.done);
}

function finishPause(state: PauseState): void {
  clearTimeout(state.timer);
  state.signal?.removeEventListener('abort', state.done);
  state.resolve();
}
