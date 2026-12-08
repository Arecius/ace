import { operation, reject, rejectTool } from '@/core/operation.ts';
import type { ComposeInvocation } from '@/infrastructure/compose.ts';
import type { Docker, DockerInspection } from '@/infrastructure/docker.ts';
import type { Compose } from '@/stacks/compose.ts';
import { proxyRouteLabel, proxyRoutesOfContext } from '@/stacks/lib/proxyConfig.ts';
import type { DerivedContext } from '@/stacks/operations/derive.ts';
import { trySyncProxy } from '@/stacks/operations/proxySync.ts';

type StartInput = {
  compose: Compose;
  docker?: Docker;
  inspection?: DockerInspection;
  context: DerivedContext;
  services: string[];
};

type StartOutput = { exitCode: number | null };

type ValidatedStart = { invocation: ComposeInvocation };

/**
 * Stacks.Start: runs `compose up` attached to the terminal for the named services, or for all.
 *
 * @returns The exit code of Compose, always 0.
 * @error `service_unknown`: a named service is not in the Compose model.
 * @error `compose_failed`: Compose ended with another exit code, which goes in the field
 *   `childExitCode`.
 */
export const Start = operation({
  name: 'Stacks.Start',
  validate,
  process,
});

async function validate({ compose, context, services }: StartInput): Promise<ValidatedStart> {
  const invocation = await compose.prepare({ context });
  const declared = Object.keys(invocation.model.services);

  if (services.some((service) => !declared.includes(service))) {
    return reject('service_unknown');
  }

  return { invocation };
}

// How often the readiness watcher looks for a running routed container, and how many times.
const watchIntervalMs = 500;
const watchAttempts = 120;

async function process(input: StartInput, loaded: ValidatedStart): Promise<StartOutput> {
  const { compose, docker, inspection, context, services } = input;
  const { invocation } = loaded;
  const proxied = docker && inspection && proxyRoutesOfContext(context).length > 0;

  // Compose stays attached, so the proxy is synced as soon as a routed container runs, not after.
  const { composeProject, workspaceName: workspace } = context;

  const watch = proxied
    ? watchRoutedContainers({ docker, inspection, composeProject, workspace })
    : null;

  try {
    // Foreground (stream) mode, no `-d`: stdin, stdout and stderr are inherited through the
    // ProcessRunner's `stream` output mode.
    const result = await compose.command({
      invocation,
      argv: ['up', ...services],
      stream: true,
      stdin: 'inherit',
      // Attached mode has no wall-clock deadline; it ends on child exit or cancellation.
      timeoutMs: null,
    });

    if (result.exitCode !== 0) {
      return rejectTool(
        'docker compose',
        'compose_failed',
        { stderr: result.stderr, exitCode: result.exitCode },
        { childExitCode: result.exitCode },
      );
    }

    return { exitCode: 0 };
  } finally {
    await watch?.stop();

    // Whatever the attached run left running or stopped is what the proxy serves.
    if (proxied) {
      await trySyncProxy({ docker, inspection, workspace });
    }
  }
}

type RouteWatch = {
  docker: Docker;
  inspection: DockerInspection;
  composeProject: string;
  workspace: string;
};

// Starts the watcher; `stop` ends it, even in the middle of its wait, and returns once it is over.
function watchRoutedContainers(watch: RouteWatch): { stop: () => Promise<void> } {
  const controller = new AbortController();
  const settled = syncOnceRouted(watch, controller.signal);

  return {
    stop: () => {
      controller.abort();

      return settled;
    },
  };
}

// Syncs the proxy once a container of the stack that carries routes is running. Best effort: a
// failed look is not worth stopping the attached run for, and the sync when it ends has the last
// word.
async function syncOnceRouted(watch: RouteWatch, signal: AbortSignal): Promise<void> {
  const { docker, inspection, composeProject, workspace } = watch;

  for (let attempt = 0; attempt < watchAttempts && !signal.aborted; attempt += 1) {
    if (await routedContainerRunning(inspection, composeProject)) {
      await trySyncProxy({ docker, inspection, composeProject, workspace });

      return;
    }

    await pause(watchIntervalMs, signal);
  }
}

async function routedContainerRunning(
  inspection: DockerInspection,
  composeProject: string,
): Promise<boolean> {
  try {
    const containers = await inspection.listByLabel(
      'container',
      `com.docker.compose.project=${composeProject}`,
    );

    return containers.some(
      (container) =>
        Boolean(container.Config?.Labels?.[proxyRouteLabel]) &&
        container.State?.Status === 'running',
    );
  } catch {
    return false;
  }
}

// Waits, ending early and without leaving its timer behind when the signal aborts.
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();

      return;
    }

    const timer = setTimeout(done, ms);

    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }

    signal.addEventListener('abort', done, { once: true });
  });
}
