import { fail, type OperationResult } from '@/core/operation.ts';
import { attempt } from '@/cli/attempt.ts';
import { createCloudflared } from '@/infrastructure/cloudflared.ts';
import { createDocker, createDockerInspection, createCompose } from '@/docker/docker.ts';
import { runWithTrace } from '@/core/trace.ts';
import { FetchShareCredentials } from '@/stacks/operations/fetchShareCredentials.ts';
import { FetchShareProvider } from '@/stacks/operations/fetchShareProvider.ts';
import { shareConfirmationQuestion, shareProviderProblem } from '@/cli/output.ts';
import { ShareStart, type ShareStartInput } from '@/stacks/operations/share/start.ts';
import { ShareStop } from '@/stacks/operations/share/stop.ts';
import type { Call, Outcome } from './call.ts';

// The provider every share on this machine uses when --provider does not say.
const providerVariable = 'ACE_SHARE_PROVIDER';
// The domain of the Cloudflare account every share on this machine gets a hostname under.
const domainVariable = 'ACE_SHARE_DOMAIN';

// The operation never asks: it refuses to publish until the run is confirmed, after every other
// refusal. Only then is the person asked. With no terminal, or with --json, the refusal stands.
async function startAfterAsking(
  call: Call,
  start: (confirmed: boolean) => Promise<OperationResult<unknown>>,
): Promise<OperationResult<unknown>> {
  const refused = await start(call.input.yes === true);

  if (refused.success || refused.errors[0].id !== 'share_confirmation_required') {
    return refused;
  }

  const answer = await call.question(shareConfirmationQuestion(refused.errors[0].endpoints));

  if (!answer.success || answer.data === null) {
    return answer.success ? refused : answer;
  }

  return answer.data ? start(true) : fail('share_declined');
}

// `ace share [endpoint ...]`: publishes endpoints of the workspace's stack on the internet through
// a tunnel, and with --stop ends that.
export async function shareCommand(call: Call): Promise<Outcome> {
  const { input, trace, runner, signal, refuse, complete } = call;
  const endpoints = input.command.slice(1);
  const machineProvider = Deno.env.get(providerVariable);

  call.performs(input.stop ? 'Share.Stop' : 'Share.Start');

  const configured = await runWithTrace(trace, () =>
    FetchShareProvider.execute({ configured: machineProvider }),
  );

  if (configured.invalid !== null) {
    return refuse(shareProviderProblem(providerVariable, configured.invalid));
  }

  const derived = await call.derive();

  if (!derived.success) {
    return complete(derived);
  }

  const { data: context } = derived;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });
  const named = { ...trace, projectId: context.manifest.project.id };

  if (input.stop) {
    return complete(
      await attempt(named, () => ShareStop.execute({ docker, inspection, context, endpoints })),
    );
  }

  const env = Deno.env.toObject();

  const credentials = await runWithTrace(named, () =>
    FetchShareCredentials.execute({ auth: input.auth === true, env }),
  );

  const request: ShareStartInput = {
    compose: createCompose({ runner, signal }),
    docker,
    inspection,
    context,
    endpoints,
    all: input.all,
    provider: input.provider ?? configured.provider,
    hostname: input.hostname?.toLowerCase(),
    domain: env[domainVariable]?.toLowerCase(),
    cloudflared: createCloudflared({ runner, signal, env }),
    rewriteHost: input['rewrite-host'],
    ...credentials,
  };

  return complete(
    await startAfterAsking(call, (confirmed) =>
      attempt(named, () => ShareStart.execute({ ...request, confirmed })),
    ),
  );
}
