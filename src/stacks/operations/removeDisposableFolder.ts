import { isAbsolute, parse } from '@std/path';
import { createDocker, tryCommand } from '@/infrastructure/docker.ts';
import { contains } from '@/infrastructure/paths.ts';
import {
  hostEnvironment,
  processSucceeded,
  runDocker,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { cleanupMounts, helperImage, remainingPaths } from '@/infrastructure/rootCleanup.ts';
import { operation } from '@/core/operation.ts';
import { withFolderMutex } from '@/infrastructure/localSockets.ts';
import { admissionLock } from '@/runs/lib/admission.ts';
import { Open, type RunOwner } from '@/runs/operations/open.ts';
import { slotPoolDir } from '@/slots/queries/poolDir.ts';

export type RemoveDisposableFolderInput = {
  folder: string;
  // The Compose project the helper container is labelled with and its run owner is opened for.
  project: string;
  runner: ProcessRunner;
};

export type CleanupResult = { complete: boolean; remaining: string[] };

/**
 * Stacks.RemoveDisposableFolder: deletes a disposable folder. Call it only for a folder whose
 * deletion is already authorized and whose writers have stopped. The host attempt is the
 * permission probe: ordinary cleanup starts no container. Only when the host refuses for
 * permission does a short-lived root helper container empty the folder, and never while a running
 * container has a writable bind on it.
 *
 * @returns Whether the folder is gone, and the paths that are left. It never rejects: a folder it
 *   may not touch (an alias, a symlink, a mount inside) is reported as left.
 */
export const RemoveDisposableFolder = operation({
  name: 'Stacks.RemoveDisposableFolder',
  context: ({ folder, project }: RemoveDisposableFolderInput) => ({ folder, project }),
  process,
});

async function process({
  folder,
  project,
  runner,
}: RemoveDisposableFolderInput): Promise<CleanupResult> {
  // Reject aliases before any host deletion as well as before mounting the folder.
  if (!isAbsolute(folder) || folder === parse(folder).root || /[,\n\r\0]/.test(folder)) {
    return result([folder]);
  }

  try {
    if ((await Deno.lstat(folder)).isSymlink || (await Deno.realPath(folder)) !== folder) {
      return result([folder]);
    }
  } catch (error) {
    return result(error instanceof Deno.errors.NotFound ? [] : [folder]);
  }

  const boundaries = await cleanupMounts(folder);

  if (boundaries.length) {
    return result(boundaries, false);
  }

  try {
    await Deno.remove(folder, { recursive: true });

    return result([]);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return result([]);
    }

    if (!permissionFailure(error)) {
      return result(await remainingPaths(folder));
    }
  }

  const controller = new AbortController();
  const docker = createDocker({ runner, signal: controller.signal });
  const deadline = Date.now() + 30000;
  const name = `ace-root-cleanup-${crypto.randomUUID()}`;

  let owner: RunOwner;

  try {
    const admission = await admissionLock(slotPoolDir(), project);

    owner = await withFolderMutex(admission, () =>
      Open.execute({
        registration: {
          project,
          task: 'root cleanup',
          cancel: () => controller.abort(),
        },
      }),
    );
  } catch {
    return result(await remainingPaths(folder), false);
  }

  let removedContainer = false;
  let helperSucceeded = false;

  try {
    // A deploy script can leave a detached writer. Refuse cleanup while any running container
    // has a writable bind intersecting this folder, including a bind of its parent.
    const running = await tryCommand(docker, ['ps', '--quiet'], deadline);

    if (!running || !processSucceeded(running)) {
      return result(await remainingPaths(folder));
    }

    for (const id of running.stdout.trim().split(/\s+/).filter(Boolean)) {
      const inspected = await tryCommand(
        docker,
        ['inspect', '--format', '{{json .Mounts}}', id],
        deadline,
      );

      if (!inspected || !processSucceeded(inspected)) {
        return result(await remainingPaths(folder));
      }

      const mounts = JSON.parse(inspected.stdout) as {
        Type: string;
        Source: string;
        RW: boolean;
      }[];

      if (
        mounts.some(
          (mount) =>
            mount.Type === 'bind' &&
            mount.RW &&
            (contains(folder, mount.Source) || contains(mount.Source, folder)),
        )
      ) {
        return result(await remainingPaths(folder));
      }
    }

    const ran = await runDocker(runner, {
      argv: [
        'run',
        '--rm',
        '--name',
        name,
        '--pull=missing',
        '--network',
        'none',
        '--user',
        '0:0',
        '--read-only',
        '--cap-drop=ALL',
        '--cap-add=DAC_OVERRIDE',
        '--cap-add=FOWNER',
        '--security-opt=no-new-privileges',
        '--pids-limit=32',
        '--memory=32m',
        '--cpus=0.5',
        '--label',
        `com.docker.compose.project=${project}`,
        '--label',
        `dev.ace.operation=${name}`,
        '--label',
        `dev.ace.owner=${owner.path}`,
        '--label',
        'dev.ace.root-cleanup=true',
        '--mount',
        `type=bind,src=${folder},dst=/cleanup,bind-recursive=disabled,bind-propagation=rprivate`,
        '--entrypoint',
        '/bin/sh',
        helperImage,
        '-c',
        'find /cleanup -xdev -depth -mindepth 1 -delete',
      ],
      cwd: folder,
      env: hostEnvironment(),
      stdin: 'closed',
      output: 'capture',
      timeoutMs: Math.max(1, deadline - Date.now()),
      signal: controller.signal,
    });

    helperSucceeded = processSucceeded(ran);
  } catch {
    // Namespace restrictions, unavailable Docker, invalid inspection or timeouts all preserve
    // the ordinary cleanup failure. Never change user namespaces to acquire host root.
  } finally {
    // --rm handles normal exit; explicitly remove a timed-out/disconnected container as well.
    const cleanup = createDocker({ runner, signal: new AbortController().signal });

    try {
      const removed = await tryCommand(cleanup, ['rm', '--force', name], Date.now() + 5000);

      removedContainer =
        removed !== null &&
        (processSucceeded(removed) || /No such container/i.test(removed.stderr));
    } catch {
      // Preserve the refused owner socket so normal recovery can find this helper.
    }

    await owner.close(!removedContainer);
  }

  // Re-read after the container: a mount may have appeared since the first host attempt.
  const remainingMounts = await cleanupMounts(folder);

  if (remainingMounts.length) {
    return result(remainingMounts, false);
  }

  try {
    await Deno.remove(folder, { recursive: true });
  } catch {
    // The exact paths below describe any remaining host or namespace restriction.
  }

  const left = await remainingPaths(folder);

  return result(left, helperSucceeded && removedContainer && !left.length);
}

function permissionFailure(error: unknown): boolean {
  return (
    error instanceof Deno.errors.PermissionDenied ||
    (error instanceof Error && /permission denied|operation not permitted/i.test(error.message))
  );
}

function result(remaining: string[], complete = remaining.length === 0): CleanupResult {
  return { complete, remaining };
}
