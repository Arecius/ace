import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection, createCompose } from '@/docker/docker.ts';
import { runWithTrace } from '@/core/trace.ts';
import { FetchDebugTerminal } from '@/stacks/operations/fetchDebugTerminal.ts';
import { DebugAttach } from '@/stacks/operations/debug/attach.ts';
import { DebugFetch, type Reaches } from '@/stacks/operations/debug/fetch.ts';
import type { Call, Outcome } from './call.ts';

// `ace debug [service]`: how the services of the workspace are debugged, and with a service that
// has a terminal, on a terminal, the terminal of its container.
export async function debugCommand(call: Call, reaches?: Reaches): Promise<Outcome> {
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

  const attach = await runWithTrace(named, () =>
    FetchDebugTerminal.execute({
      manifest: context.manifest,
      service,
      atTerminal: !input.json && inputIsTerminal(),
    }),
  );

  if (attach === null) {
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
        service: attach,
        index: input.index ?? null,
        notice,
      }),
    ),
  );
}
