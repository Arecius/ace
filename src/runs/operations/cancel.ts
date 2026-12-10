import { connectSocket } from '@/infrastructure/localSockets.ts';
import { operation, reject } from '@/core/operation.ts';
import { ownerPath } from '@/runs/lib/ownerPath.ts';
import { deadOwner } from '@/runs/queries/deadOwner.ts';
import type { LiveRun } from '@/runs/queries/liveRuns.ts';
import { FetchFolder } from '@/slots/operations/fetchFolder.ts';

type CancelInput = {
  // The live runs found for this workspace (`liveRuns`).
  runs: LiveRun[];
  timeoutMs?: number;
};

/**
 * Runs.Cancel: asks only the exact owner sockets discovered for this workspace to cancel, then
 * waits until each owner has ended. The owning process uses its normal cancellation path,
 * including teardown and cleanup, before closing its socket.
 *
 * @returns Nothing once every run has ended.
 * @error `run_owner_invalid`: a run's owner is not an owner socket Ace can trust.
 * @error `cleanup_incomplete`: a run did not end in time, with `stack_task_cancel_timeout`
 *   (`task`) per run.
 */
export const Cancel = operation({
  name: 'Runs.Cancel',
  validate,
  process,
});

async function validate({ runs }: CancelInput): Promise<string> {
  const folder = await FetchFolder.execute({});

  if (runs.some((run) => !ownerPath(run.path, folder))) {
    reject('run_owner_invalid');
  }

  return folder;
}

async function process({ runs, timeoutMs = 30000 }: CancelInput, folder: string): Promise<void> {
  for (const run of runs) {
    await askToCancel(run.path);
  }

  const deadline = Date.now() + timeoutMs;
  let pending = runs;

  while (pending.length) {
    pending = await stillLive(pending, folder);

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

async function stillLive(runs: LiveRun[], folder: string): Promise<LiveRun[]> {
  const live: LiveRun[] = [];

  for (const run of runs) {
    try {
      await Deno.lstat(run.path);

      if (!(await deadOwner(run.path, folder))) {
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
