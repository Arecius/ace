import { dirname, join } from '@std/path';
import type { NoticeSink } from '@/core/notice.ts';
import { operation, reject } from '@/core/operation.ts';
import { acceptEach, fitsSocketPath } from '@/infrastructure/localSockets.ts';
import { recordFile } from '@/runs/lib/records.ts';
import { socketPathTooLong } from '@/slots/pool.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

export type RunRegistration = {
  project: string;
  task: string;
  cancel: () => void;
  // Where the run says its owner has trouble answering; the run itself goes on.
  notice?: NoticeSink;
};

// Without a registration the owner answers probes and writes no record.
type OpenInput = { registration?: RunRegistration };

export type RunOwner = {
  path: string;
  close(preserve: boolean): Promise<void>;
};

// What closing a run's owner has to stop and remove.
type OpenOwner = {
  path: string;
  recordPath: string;
  // The record, open and locked for as long as this process owns the run.
  record: Deno.FsFile | null;
  listener: Deno.UnixListener;
  closing: AbortController;
  accepting: Promise<void>;
  connections: Set<Promise<void>>;
};

/**
 * Runs.Open: opens the owner of a run (a task, a pull, a teardown): a socket in the slot folder
 * that answers liveness probes and takes a cancel, and a record beside it that registers the run
 * under its project, locked for as long as the run lives. Like slot holders, a run's socket becomes
 * unconnectable on process death, including SIGKILL. A live owner can refuse a connection too, when
 * it is stopped or too busy to accept, so it also holds the lock on its record: an owner whose
 * record is locked is never taken for an ended one (`deadOwner`).
 *
 * @returns The owner's socket path, and what closes it; `preserve` keeps its socket and record
 *   for a later command to recover.
 * @error `slot_pool_unusable:path_too_long`: the owner's socket path does not fit.
 */
export const Open = operation({
  name: 'Runs.Open',
  validate,
  process,
});

function validate(): string {
  const path = join(slotPoolDir(), `r-${crypto.randomUUID().slice(0, 8)}.sock`);

  // A socket cannot bind a longer path, and the bind would fail without saying why.
  if (!fitsSocketPath(path)) {
    return reject(socketPathTooLong);
  }

  return path;
}

async function process({ registration }: OpenInput, path: string): Promise<RunOwner> {
  await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const listener = Deno.listen({ transport: 'unix', path });
  const recordPath = recordFile(path, registration?.project);

  const record = registration
    ? await writeRunRecord(registration, { path, recordPath, listener })
    : null;

  const connections = new Set<Promise<void>>();
  const closing = new AbortController();

  const accepting = acceptConnections(
    { listener, closing: closing.signal, connections },
    registration,
  );

  const owner: OpenOwner = {
    path,
    recordPath,
    record,
    listener,
    closing,
    accepting,
    connections,
  };

  return { path, close: (preserve) => closeRunOwner(owner, preserve) };
}

// Registers the run under its owner socket and gives its record back locked; the record is
// locked before it gets its name, so nobody finds it unlocked. A failure takes the socket down
// with it.
async function writeRunRecord(
  registration: RunRegistration,
  socket: { path: string; recordPath: string; listener: Deno.UnixListener },
): Promise<Deno.FsFile> {
  const { path, recordPath, listener } = socket;
  const temporary = `${recordPath}.tmp`;
  let record: Deno.FsFile | null = null;

  try {
    record = await Deno.open(temporary, { write: true, createNew: true, mode: 0o600 });

    await record.write(
      new TextEncoder().encode(
        JSON.stringify({ project: registration.project, task: registration.task }),
      ),
    );

    await record.lock(true);
    await Deno.rename(temporary, recordPath);

    return record;
  } catch (error) {
    record?.close();
    listener.close();
    await Deno.remove(temporary).catch(() => {});
    await Deno.remove(path).catch(() => {});
    throw error;
  }
}

// Failures of the listener in a row after which the owner says so once; it keeps accepting.
const acceptFailureLimit = 10;

function acceptConnections(
  socket: { listener: Deno.UnixListener; closing: AbortSignal; connections: Set<Promise<void>> },
  registration?: RunRegistration,
): Promise<void> {
  const { listener, closing, connections } = socket;
  const notice = registration?.notice ?? (() => {});

  return acceptEach({
    listener,
    closing,
    handle: (connection) => {
      const handling = handleConnection(connection, registration);

      connections.add(handling);
      handling.finally(() => connections.delete(handling));
    },
    limit: {
      failures: acceptFailureLimit,
      reached: (failures) =>
        notice({ id: 'run_owner_not_accepting', task: registration?.task ?? null, failures }),
    },
  });
}

// A byte of 1 asks the run to cancel; a bare connection is a liveness probe.
async function handleConnection(
  connection: Deno.UnixConn,
  registration?: RunRegistration,
): Promise<void> {
  const timer = setTimeout(() => connection.close(), 1000);

  try {
    const message = new Uint8Array(1);

    if ((await connection.read(message)) === 1 && message[0] === 1) {
      registration?.cancel();
    }
  } catch {
    // A liveness probe closes without a message; cancellation is explicit.
  } finally {
    clearTimeout(timer);

    try {
      connection.close();
    } catch {
      /* Already closed by the read deadline. */
    }
  }
}

async function closeRunOwner(owner: OpenOwner, preserve: boolean): Promise<void> {
  const { path, recordPath, record, listener, closing, accepting, connections } = owner;

  closing.abort();
  listener.close();
  await accepting;
  await Promise.all(connections);
  // What stays after this is for a later command to recover: the owner has ended, whatever the
  // process still does.
  record?.close();

  if (!preserve) {
    await Deno.remove(path).catch(() => {});
    await Deno.remove(recordPath).catch(() => {});
  }
}
