import { basename, dirname, join, resolve } from '@std/path';
import { reject, rejectTool, rejectWith, attempt } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { fitsSocketPath } from '@/infrastructure/local-sockets.ts';
import { slotPoolDir, socketPathTooLong } from '@/slots/pool.ts';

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

type RunRegistration = { project: string; task: string; cancel: () => void };
type LiveRun = { path: string; task: string };

// Like slot holders, a run's socket becomes unconnectable on process death, including SIGKILL.
// Its random path remains as local evidence; a missing socket is never proof of a dead owner.
export async function openRunOwner(registration?: RunRegistration): Promise<{
  path: string;
  close(preserve: boolean): Promise<void>;
}> {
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

  if (registration) {
    const temporary = `${recordPath}.tmp`;

    try {
      await Deno.writeTextFile(
        temporary,
        JSON.stringify({ project: registration.project, task: registration.task }),
        { mode: 0o600, createNew: true },
      );

      await Deno.rename(temporary, recordPath);
    } catch (error) {
      listener.close();
      await Deno.remove(temporary).catch(() => {});
      await Deno.remove(path).catch(() => {});
      throw error;
    }
  }

  const connections = new Set<Promise<void>>();

  const accepting = (async () => {
    try {
      for await (const connection of listener) {
        const handling = (async () => {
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
        })();

        connections.add(handling);
        handling.finally(() => connections.delete(handling));
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.BadResource)) {
        throw error;
      }
    }
  })();

  return {
    path,
    async close(preserve) {
      listener.close();
      await accepting;
      await Promise.all(connections);

      if (!preserve) {
        await Deno.remove(path).catch(() => {});
        await Deno.remove(recordPath).catch(() => {});
      }
    },
  };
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

    const connection = await Deno.connect({ transport: 'unix', path });
    connection.close();

    return false;
  } catch (error) {
    return error instanceof Deno.errors.ConnectionRefused;
  }
}

// Use the same conservative owner proof as recovery: only a refused owner socket is dead.
export async function liveTaskRuns(docker: Docker, project: string): Promise<LiveRun[]> {
  const runs = new Map<string, string>();
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });

  async function readRecord(name: string): Promise<boolean> {
    const matched = /^(r-[0-9a-f]{8}\.sock)(?:\.(.+))?\.json$/.exec(name);

    if (!matched) {
      return true;
    }

    const scoped = matched[2];

    if (scoped && scoped !== encodeURIComponent(project)) {
      return true;
    }

    const path = join(folder, matched[1]);
    let record: { project?: unknown; task?: unknown } | null = null;

    try {
      record = JSON.parse(await Deno.readTextFile(join(folder, name)));
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return true;
      }

      // Legacy malformed records have no trustworthy workspace identity. Isolate them;
      // Docker labels below still discover their containers. Scoped records fail closed.
      if (!scoped && error instanceof SyntaxError) {
        return true;
      }

      return false;
    }

    if (scoped && (record?.project !== project || typeof record.task !== 'string')) {
      return false;
    }

    if (
      record?.project === project &&
      typeof record.task === 'string' &&
      !(await deadOwner(path))
    ) {
      runs.set(path, record.task);
    }

    return true;
  }

  for await (const entry of Deno.readDir(folder)) {
    if (!(await readRecord(entry.name))) {
      return reject('run_owner_invalid');
    }
  }

  const deadline = Date.now() + 20000;

  const listed = await docker.command(
    [
      'ps',
      '--all',
      '--quiet',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--filter',
      'label=dev.ace.operation',
    ],
    deadline,
  );

  if (!processSucceeded(listed)) {
    return rejectTool('docker', 'docker_inspect_failed', listed);
  }

  for (const id of listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)) {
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
      runs.set(owner, labels['dev.ace.task'] ?? run);
    }
  }

  return [...runs].map(([path, task]) => ({ path, task }));
}

// Ask only the exact owner sockets discovered for this workspace. The owning process uses its
// normal cancellation path, including teardown and cleanup, before closing its socket.
export async function cancelTaskRuns(runs: LiveRun[], timeoutMs = 30000): Promise<void> {
  for (const run of runs) {
    if (!ownerPath(run.path)) {
      reject('run_owner_invalid');
    }

    try {
      const connection = await Deno.connect({ transport: 'unix', path: run.path });

      try {
        await connection.write(new Uint8Array([1]));
      } finally {
        connection.close();
      }
    } catch {
      // It may have ended since discovery; the bounded wait below verifies that.
    }
  }

  const deadline = Date.now() + timeoutMs;
  let pending = runs;

  while (pending.length) {
    const live: LiveRun[] = [];

    for (const run of pending) {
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

    pending = live;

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

export async function recoverTaskRuns(
  docker: Docker,
  project: string,
  // The pending cleanup the caller already holds, which a `cleanup_incomplete` adds to.
  earlier: string[],
): Promise<void> {
  const deadline = Date.now() + 20000;

  const listed = await attempt(null, () =>
    docker.command(
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        `label=com.docker.compose.project=${project}`,
        '--filter',
        'label=dev.ace.operation',
      ],
      deadline,
    ),
  );

  const pending: string[] = [];
  const owners = new Set<string>();

  async function removeOne(id: string): Promise<string | null> {
    const inspected = await attempt(null, () => docker.inspect('container', id, deadline));

    if (!inspected.success) {
      return id;
    }

    const container = inspected.data;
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
      return null;
    }

    // Re-inspect the immutable ID immediately before removal, just as the run's final sweep does.
    const containerId = container.Id;
    const verified = await attempt(null, () => docker.inspect('container', containerId, deadline));

    if (!verified.success) {
      return container.Id;
    }

    const current = verified.data;
    const currentLabels = current?.Config?.Labels ?? {};

    if (!current) {
      return null;
    }

    if (
      current.Id !== container.Id ||
      currentLabels['com.docker.compose.project'] !== project ||
      currentLabels['dev.ace.operation'] !== run ||
      currentLabels['dev.ace.owner'] !== owner
    ) {
      return null;
    }

    const currentId = current.Id;

    const removed = await attempt(null, () =>
      docker.command(['rm', '--force', currentId], deadline),
    );

    if (!removed.success || !processSucceeded(removed.data)) {
      return current.Name ?? current.Id;
    }

    owners.add(owner);

    return null;
  }

  if (!listed.success || !processSucceeded(listed.data)) {
    pending.push(project);
  } else {
    for (const id of listed.data.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)) {
      const incomplete = await removeOne(id);

      if (incomplete) {
        pending.push(incomplete);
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
