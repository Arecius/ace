import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { createCompose } from '@/stacks/compose.ts';
import { debugHost } from '@/stacks/lib/debuggers.ts';
import { DebugAttach } from '@/stacks/operations/debugAttach.ts';
import { DebugFetch, type Reaches } from '@/stacks/operations/debugFetch.ts';
import type { Call, Outcome } from './call.ts';

const reachTimeoutMs = 1000;

// Whether something accepts a connection on a port of this machine, within a second.
export async function reachesPort(port: number): Promise<boolean> {
  const limit = AbortSignal.timeout(reachTimeoutMs);

  try {
    const connection = await Deno.connect({ hostname: debugHost, port, signal: limit });

    connection.close();

    return true;
  } catch {
    return false;
  }
}

// `ace debug [service]`: how the services of the workspace are debugged, and with a service that
// has a terminal, on a terminal, the terminal of its container.
export async function debugCommand(call: Call, reaches: Reaches = reachesPort): Promise<Outcome> {
  const { input, action, trace, runner, signal, notice, inputIsTerminal, complete } = call;
  const service = action ?? null;

  call.performs('Debug.Fetch');

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  const { data: context } = derived;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const named = { ...trace, projectId: context.manifest.project.id };

  // With nobody at a terminal there is nothing to attach: the command says how to debug instead.
  const attaches =
    service !== null &&
    context.manifest.debug[service]?.terminal === true &&
    !input.json &&
    inputIsTerminal();

  if (!attaches) {
    return complete(
      await attempt(named, () => DebugFetch.execute({ inspection, context, service, reaches })),
    );
  }

  call.performs('Debug.Attach');

  return complete(
    await attempt(named, () =>
      DebugAttach.execute({
        compose: createCompose({ runner, signal }),
        inspection,
        context,
        service,
        index: input.index ?? null,
        notice,
      }),
    ),
  );
}
