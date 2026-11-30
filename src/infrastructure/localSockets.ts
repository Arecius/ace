// What processes of one user on one machine use to coordinate without a daemon: a lock file held
// for a moment, and Unix sockets that live exactly as long as the process that listens on them.

// macOS allows socket paths of 104 bytes with the closing zero byte, Linux 108.
const maxSocketPathBytes = 103;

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
  const state = { listener, afterClose, released: false, answer: new TextEncoder().encode(line) };

  listener.unref();
  answerLoop(state);

  return () => releaseListener(state);
}

type ListenerState = {
  listener: Deno.Listener;
  afterClose: () => Promise<void>;
  released: boolean;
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

async function answerLoop(state: ListenerState): Promise<void> {
  while (!state.released) {
    try {
      tell(state, await state.listener.accept());
    } catch (error) {
      if (state.released || error instanceof Deno.errors.BadResource) {
        return;
      }
    }
  }
}

async function releaseListener(state: ListenerState): Promise<void> {
  if (state.released) {
    return;
  }

  // eslint-disable-next-line no-param-reassign -- shared with the accept loop
  state.released = true;
  state.listener.close();
  await state.afterClose();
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
