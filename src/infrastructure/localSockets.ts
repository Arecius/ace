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

export const fitsSocketPath = (path: string) =>
  new TextEncoder().encode(path).length <= maxSocketPathBytes;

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
