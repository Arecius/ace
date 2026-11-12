import { isAbsolute, join, parse } from '@std/path';
import { contains } from '@/infrastructure/paths.ts';
import { createDocker } from '@/infrastructure/docker.ts';
import {
  hostEnvironment,
  processSucceeded,
  runDocker,
  type ProcessRunner,
} from '@/infrastructure/process.ts';
import { openRunOwner, withRunAdmission } from '@/tasks/run-owner.ts';

// A known toolset, independent of service entrypoints, shells and users. Pull only on the
// exceptional path; a cached digest works offline and a missing image fails closed.
const image = 'alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f';

function permissionFailure(error: unknown): boolean {
  return (
    error instanceof Deno.errors.PermissionDenied ||
    (error instanceof Error && /permission denied|operation not permitted/i.test(error.message))
  );
}

// List exact remaining paths without following links. An unreadable directory is itself a
// remaining path; its children cannot be enumerated reliably with the host's permissions.
export async function remainingPaths(folder: string): Promise<string[]> {
  const paths: string[] = [];

  async function walk(path: string): Promise<void> {
    try {
      const info = await Deno.lstat(path);
      paths.push(path);

      if (info.isDirectory) {
        for await (const entry of Deno.readDir(path)) {
          await walk(join(path, entry.name));
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound) && !paths.includes(path)) {
        paths.push(path);
      }
    }
  }

  await walk(folder);

  return paths.sort();
}

type CleanupResult = { complete: boolean; remaining: string[] };

function result(remaining: string[], complete = remaining.length === 0): CleanupResult {
  return { complete, remaining };
}

// Call only for a disposable folder whose deletion is already authorized and whose writers
// have stopped. The host attempt is the permission probe: ordinary cleanup starts no container.
export async function removeDisposableFolder({
  folder,
  project,
  runner,
}: {
  folder: string;
  project: string;
  runner: ProcessRunner;
}): Promise<CleanupResult> {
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

  let owner: Awaited<ReturnType<typeof openRunOwner>>;

  try {
    owner = await withRunAdmission(project, () =>
      openRunOwner({
        project,
        task: 'root cleanup',
        cancel: () => controller.abort(),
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
    const running = await docker.command(['ps', '--quiet'], deadline);

    if (!running.success || !processSucceeded(running.data)) {
      return result(await remainingPaths(folder));
    }

    for (const id of running.data.stdout.trim().split(/\s+/).filter(Boolean)) {
      const inspected = await docker.command(
        ['inspect', '--format', '{{json .Mounts}}', id],
        deadline,
      );

      if (!inspected.success || !processSucceeded(inspected.data)) {
        return result(await remainingPaths(folder));
      }

      const mounts = JSON.parse(inspected.data.stdout) as {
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
        image,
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

    helperSucceeded = ran.success && processSucceeded(ran.data);
  } catch {
    // Namespace restrictions, unavailable Docker, invalid inspection or timeouts all preserve
    // the ordinary cleanup failure. Never change user namespaces to acquire host root.
  } finally {
    // --rm handles normal exit; explicitly remove a timed-out/disconnected container as well.
    const cleanup = createDocker({ runner, signal: new AbortController().signal });

    try {
      const removed = await cleanup.command(['rm', '--force', name], Date.now() + 5000);
      removedContainer =
        removed.success &&
        (processSucceeded(removed.data) || /No such container/i.test(removed.data.stderr));
    } catch {
      // Preserve the refused owner socket so normal recovery can find this helper.
    }

    await owner.close(!removedContainer);
  }

  try {
    await Deno.remove(folder, { recursive: true });
  } catch {
    // The exact paths below describe any remaining host or namespace restriction.
  }

  const left = await remainingPaths(folder);

  return result(left, helperSucceeded && removedContainer && !left.length);
}
