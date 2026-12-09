import { basename, dirname, join, resolve } from '@std/path';
import { reject, rejectTool, rejectWith } from '@/core/operation.ts';
import { type Docker, tryCommand, tryInspect } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import type { NoticeSink } from '@/core/notice.ts';
import {
  acceptEach,
  connectSocket,
  fitsSocketPath,
  lockHeld,
} from '@/infrastructure/localSockets.ts';
import { slotPoolDir, socketPathTooLong } from '@/slots/pool.ts';
import { outputLines } from '@/stacks/lib/outputLines.ts';

// Serialize owner admission with down's live-owner check and teardown. Runs release the mutex
// once their owner is registered, so pulls, tasks and shard teardowns never hold it.
export async function withRunAdmission<T>(project: string, work: () => Promise<T>): Promise<T> {
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(project));

  const key = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );

  const mutex = await Deno.open(join(folder, `w-${key}.lock`), {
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

type RunRegistration = {
  project: string;
  task: string;
  cancel: () => void;
  // Where the run says its owner has trouble answering; the run itself goes on.
  notice?: NoticeSink;
};
type LiveRun = { path: string; task: string };

type RunOwner = {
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

// What one file of the owner folder says about a live run; `valid` false when the folder cannot
// be trusted.
type RecordRead = { valid: boolean; run: LiveRun | null };

type Recovered = { incomplete: string | null; owner: string | null };

const ignoredRecord: RecordRead = { valid: true, run: null };
const invalidRecord: RecordRead = { valid: false, run: null };

// Like slot holders, a run's socket becomes unconnectable on process death, including SIGKILL.
// Its random path remains as local evidence; a missing socket is never proof of a dead owner.
// A live owner can refuse a connection too, when it is stopped or too busy to accept, so it also
// holds the lock on its record: an owner whose record is locked is never taken for an ended one.
export async function openRunOwner(registration?: RunRegistration): Promise<RunOwner> {
  const folder = slotPoolDir();
  const path = join(folder, `r-${crypto.randomUUID().slice(0, 8)}.sock`);

  // A socket cannot bind a longer path, and the bind would fail without saying why.
  if (!fitsSocketPath(path)) {
    return reject(socketPathTooLong);
  }

  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });
  const listener = Deno.listen({ transport: 'unix', path });

  const recordPath = registration
    ? `${path}.${encodeURIComponent(registration.project)}.json`
    : `${path}.json`;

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

function ownerPath(path: string): boolean {
  return (
    /^r-[0-9a-f]{8}\.sock$/.test(basename(path)) &&
    resolve(dirname(path)) === resolve(slotPoolDir())
  );
}

async function deadOwner(path: string): Promise<boolean> {
  if (!ownerPath(path)) {
    return false;
  }

  try {
    if (!(await Deno.lstat(path)).isSocket) {
      return false;
    }

    (await connectSocket(path)).close();

    return false;
  } catch (error) {
    if (!(error instanceof Deno.errors.ConnectionRefused)) {
      return false;
    }
  }

  return !(await holdsRecord(path));
}

// Whether a process still holds a record of this owner. An owner with no record, or one of an
// Ace that did not lock it, has only its socket to speak for it.
async function holdsRecord(path: string): Promise<boolean> {
  const folder = dirname(path);
  const prefix = `${basename(path)}.`;
  const records: string[] = [];

  for await (const entry of Deno.readDir(folder)) {
    if (entry.name.startsWith(prefix) && entry.name.endsWith('.json')) {
      records.push(join(folder, entry.name));
    }
  }

  for (const record of records) {
    if (await lockHeld(record)) {
      return true;
    }
  }

  return false;
}

// Use the same conservative owner proof as recovery: only a refused owner socket is dead.
export async function liveTaskRuns(docker: Docker, project: string): Promise<LiveRun[]> {
  const runs = new Map<string, string>();
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });

  for await (const entry of Deno.readDir(folder)) {
    const read = await readRunRecord(folder, project, entry.name);

    if (!read.valid) {
      return reject('run_owner_invalid');
    }

    if (read.run) {
      runs.set(read.run.path, read.run.task);
    }
  }

  for (const { path, task } of await containerRuns(docker, project)) {
    runs.set(path, task);
  }

  return [...runs].map(([path, task]) => ({ path, task }));
}

async function readRunRecord(folder: string, project: string, name: string): Promise<RecordRead> {
  const matched = /^(r-[0-9a-f]{8}\.sock)(?:\.(.+))?\.json$/.exec(name);

  if (!matched) {
    return ignoredRecord;
  }

  const scoped = matched[2];

  if (scoped && scoped !== encodeURIComponent(project)) {
    return ignoredRecord;
  }

  const path = join(folder, matched[1]);
  let record: { project?: unknown; task?: unknown } | null = null;

  try {
    record = JSON.parse(await Deno.readTextFile(join(folder, name)));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return ignoredRecord;
    }

    // Legacy malformed records have no trustworthy workspace identity. Isolate them;
    // Docker labels below still discover their containers. Scoped records fail closed.
    if (!scoped && error instanceof SyntaxError) {
      return ignoredRecord;
    }

    return invalidRecord;
  }

  if (scoped && (record?.project !== project || typeof record.task !== 'string')) {
    return invalidRecord;
  }

  if (record?.project === project && typeof record.task === 'string' && !(await deadOwner(path))) {
    return { valid: true, run: { path, task: record.task } };
  }

  return ignoredRecord;
}

// The runs whose containers Docker still has, found by their labels.
async function containerRuns(docker: Docker, project: string): Promise<LiveRun[]> {
  const deadline = Date.now() + 20000;
  const listed = await docker.command(operationContainersArgv(project), deadline);

  if (!processSucceeded(listed)) {
    return rejectTool('docker', 'docker_inspect_failed', listed);
  }

  const runs: LiveRun[] = [];

  for (const id of outputLines(listed.stdout)) {
    const container = await docker.inspect('container', id, deadline);
    const labels = container?.Config?.Labels ?? {};
    const run = labels['dev.ace.operation'];
    const owner = labels['dev.ace.owner'];

    if (
      container?.Id &&
      labels['com.docker.compose.project'] === project &&
      run &&
      owner &&
      !(await deadOwner(owner))
    ) {
      runs.push({ path: owner, task: labels['dev.ace.task'] ?? run });
    }
  }

  return runs;
}

// The containers of the project that a run (a task, a pull, a teardown) made.
function operationContainersArgv(project: string): string[] {
  return [
    'ps',
    '--all',
    '--quiet',
    '--filter',
    `label=com.docker.compose.project=${project}`,
    '--filter',
    'label=dev.ace.operation',
  ];
}

// Ask only the exact owner sockets discovered for this workspace. The owning process uses its
// normal cancellation path, including teardown and cleanup, before closing its socket.
export async function cancelTaskRuns(runs: LiveRun[], timeoutMs = 30000): Promise<void> {
  for (const run of runs) {
    if (!ownerPath(run.path)) {
      reject('run_owner_invalid');
    }

    await askToCancel(run.path);
  }

  const deadline = Date.now() + timeoutMs;
  let pending = runs;

  while (pending.length) {
    pending = await stillLive(pending);

    if (!pending.length) {
      return;
    }

    if (Date.now() >= deadline) {
      reject(
        'cleanup_incomplete',
        ...pending.map(({ task }) => ({ id: 'stack_task_cancel_timeout', task })),
      );
    }

    await new Promise<void>((done) => {
      setTimeout(done, 50);
    });
  }
}

const cancelAnswerMs = 2000;

async function askToCancel(path: string): Promise<void> {
  try {
    const connection = await connectSocket(path);
    const timer = setTimeout(() => connection.close(), cancelAnswerMs);

    try {
      await connection.write(new Uint8Array([1]));
      // Closing before the owner closes would lose the byte on macOS: its accept fails once the
      // peer is gone. The owner closes as soon as it has read it.
      await connection.read(new Uint8Array(1));
    } finally {
      clearTimeout(timer);

      try {
        connection.close();
      } catch {
        /* Already closed by the answer deadline. */
      }
    }
  } catch {
    // It may have ended since discovery; the bounded wait below verifies that.
  }
}

async function stillLive(runs: LiveRun[]): Promise<LiveRun[]> {
  const live: LiveRun[] = [];

  for (const run of runs) {
    try {
      await Deno.lstat(run.path);

      if (!(await deadOwner(run.path))) {
        live.push(run);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        live.push(run);
      }
    }
  }

  return live;
}

export async function recoverTaskRuns(
  docker: Docker,
  project: string,
  // The pending cleanup the caller already holds, which a `cleanup_incomplete` adds to.
  earlier: string[],
): Promise<void> {
  const deadline = Date.now() + 20000;
  const listed = await tryCommand(docker, operationContainersArgv(project), deadline);
  const pending: string[] = [];
  const owners = new Set<string>();

  if (!listed || !processSucceeded(listed)) {
    pending.push(project);
  } else {
    for (const id of outputLines(listed.stdout)) {
      const recovered = await recoverOne(docker, project, id, deadline);

      if (recovered.incomplete) {
        pending.push(recovered.incomplete);
      }

      if (recovered.owner) {
        owners.add(recovered.owner);
      }
    }
  }

  if (pending.length) {
    rejectWith('cleanup_incomplete', {
      cleanupComplete: false,
      cleanupPending: [...earlier, ...pending],
    });
  }

  for (const owner of owners) {
    await Deno.remove(`${owner}.json`).catch(() => {});
    await Deno.remove(`${owner}.${encodeURIComponent(project)}.json`).catch(() => {});
    await Deno.remove(owner).catch(() => {});
  }
}

// Removes the container of a run whose owner is dead: `incomplete` says what is left of it, and
// `owner` the dead owner whose records go once everything is removed.
async function recoverOne(
  docker: Docker,
  project: string,
  id: string,
  deadline: number,
): Promise<Recovered> {
  const inspected = await tryInspect(docker, 'container', id, deadline);

  if (!inspected) {
    return unfinished(id);
  }

  const container = inspected.inspection;
  const labels = container?.Config?.Labels ?? {};
  const owner = labels['dev.ace.owner'];
  const run = labels['dev.ace.operation'];

  if (
    !container?.Id ||
    labels['com.docker.compose.project'] !== project ||
    !run ||
    !owner ||
    !(await deadOwner(owner))
  ) {
    return unfinished(null);
  }

  // Re-inspect the immutable ID immediately before removal, just as the run's final sweep does.
  const containerId = container.Id;
  const verified = await tryInspect(docker, 'container', containerId, deadline);

  if (!verified) {
    return unfinished(container.Id);
  }

  const current = verified.inspection;
  const currentLabels = current?.Config?.Labels ?? {};

  if (!current) {
    return unfinished(null);
  }

  if (
    current.Id !== container.Id ||
    currentLabels['com.docker.compose.project'] !== project ||
    currentLabels['dev.ace.operation'] !== run ||
    currentLabels['dev.ace.owner'] !== owner
  ) {
    return unfinished(null);
  }

  const currentId = current.Id;

  const removed = await tryCommand(docker, ['rm', '--force', currentId], deadline);

  if (!removed || !processSucceeded(removed)) {
    return unfinished(current.Name ?? current.Id);
  }

  return { incomplete: null, owner };
}

// A container that stays, or that is none of this cleanup's business, when `incomplete` is null.
function unfinished(incomplete: string | null): Recovered {
  return { incomplete, owner: null };
}
