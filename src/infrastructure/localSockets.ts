import { dirname } from '@std/path';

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

// Waits for the lock in a worker: a wait on a lock cannot be given up, and one left waiting in
// this thread would keep the process from ending until the holder lets go. It says when it is
// about to ask, so the time a busy machine takes to start it is not taken for a held lock.
const lockProbe = `
self.onmessage = async ({ data }) => {
  try {
    const file = await Deno.open(data, { read: true });
    self.postMessage('asking');
    await file.lock(true);
    file.close();
  } catch {
    // A file that is not there is held by nobody.
  }
  self.postMessage('free');
};
`;

// How long a probe may take to start, and how long a free lock may take to be given.
const probeStartMs = 10000;
const lockAnswerMs = 2000;

// Whether a process holds the lock on the file. The system drops a lock when its process ends, by
// whatever means, and keeps it while the process is stopped or too busy to answer; a machine too
// busy to give a free lock in time says held, never free.
export function lockHeld(path: string, answerMs = lockAnswerMs): Promise<boolean> {
  // From its text and not from a file or a blob: the built binary loads neither as a worker.
  const worker = new Worker(`data:application/javascript,${encodeURIComponent(lockProbe)}`, {
    type: 'module',
  });

  return new Promise<boolean>((resolve) => {
    let timer = setTimeout(() => resolve(true), probeStartMs);

    worker.onmessage = ({ data }) => {
      clearTimeout(timer);

      if (data === 'asking') {
        timer = setTimeout(() => resolve(true), answerMs);
      } else {
        resolve(false);
      }
    };

    // A probe that cannot run says nothing, and must not end the command that asked.
    worker.onerror = (event) => {
      event.preventDefault();
      clearTimeout(timer);
      resolve(false);
    };

    worker.postMessage(path);
  }).finally(() => worker.terminate());
}

// Like withFileMutex, in a folder of the user's own that is made first when it is missing.
export async function withFolderMutex<T>(path: string, work: () => Promise<T>): Promise<T> {
  await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });

  return withFileMutex(path, work);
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
  // Told once when this many accepts in a row have failed. The loop goes on all the same: a
  // listener that stops accepting refuses once its queue fills, and a refusal reads as a dead owner.
  limit?: { failures: number; reached: (failures: number) => void };
};

// Hands every accepted connection to `handle` until the listener is closed. A failed accept never
// ends the loop: only the owner closing the listener does. A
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

        if (failures === limit?.failures) {
          limit.reached(failures);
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
