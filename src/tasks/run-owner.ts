import { basename, dirname, join, resolve } from '@std/path';
import { fail, type OperationResult, succeed, toolFailure } from '@/core/operation.ts';
import type { Docker } from '@/infrastructure/docker.ts';
import { processSucceeded } from '@/infrastructure/process.ts';
import { slotPoolDir } from './slot-pool.ts';

// Like slot holders, a run's socket becomes unconnectable on process death, including SIGKILL.
// Its random path remains as local evidence; a missing socket is never proof of a dead owner.
export async function openRunOwner(): Promise<{
  path: string;
  close(preserve: boolean): Promise<void>;
}> {
  const folder = slotPoolDir();
  await Deno.mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `r-${crypto.randomUUID().slice(0, 8)}.sock`);
  const listener = Deno.listen({ transport: 'unix', path });

  const accepting = (async () => {
    try {
      for await (const connection of listener) {
        connection.close();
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

      if (!preserve) {
        await Deno.remove(path).catch(() => {});
      }
    },
  };
}

async function deadOwner(path: string): Promise<boolean> {
  if (
    !/^r-[0-9a-f]{8}\.sock$/.test(basename(path)) ||
    resolve(dirname(path)) !== resolve(slotPoolDir())
  ) {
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
export async function liveTaskRuns(
  docker: Docker,
  project: string,
): Promise<OperationResult<string[]>> {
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

  if (!listed.success) {
    return listed;
  }

  if (!processSucceeded(listed.data)) {
    return toolFailure('docker', 'docker_inspect_failed', listed.data);
  }

  const runs = new Map<string, string>();

  for (const id of listed.data.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)) {
    const inspected = await docker.inspect('container', id, deadline);

    if (!inspected.success) {
      return inspected;
    }

    const container = inspected.data;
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

  return succeed([...runs.values()]);
}

export async function recoverTaskRuns(
  docker: Docker,
  project: string,
  report: Record<string, unknown>,
): Promise<OperationResult<void>> {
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

  const pending: string[] = [];
  const owners = new Set<string>();

  async function removeOne(id: string): Promise<string | null> {
    const inspected = await docker.inspect('container', id, deadline);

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
    const verified = await docker.inspect('container', container.Id, deadline);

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

    const removed = await docker.command(['rm', '--force', current.Id], deadline);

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
    Object.assign(report, {
      cleanupComplete: false,
      cleanupPending: [...((report.cleanupPending as string[] | undefined) ?? []), ...pending],
    });

    return fail('cleanup_incomplete');
  }

  for (const owner of owners) {
    await Deno.remove(owner).catch(() => {});
  }

  return succeed(undefined);
}
