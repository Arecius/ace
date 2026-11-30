import { attempt } from '@/cli/attempt.ts';
import { createDocker, createDockerInspection } from '@/infrastructure/docker.ts';
import { ProxyDown } from '@/stacks/operations/proxyDown.ts';
import { ProxyStatus } from '@/stacks/operations/proxyStatus.ts';
import { ProxySync } from '@/stacks/operations/proxySync.ts';
import { ProxyTrust } from '@/stacks/operations/proxyTrust.ts';
import type { Call, Outcome } from './call.ts';

// `ace proxy status|up|down|trust`: manages the machine-wide local Caddy proxy.
export async function proxyCommand(call: Call): Promise<Outcome> {
  const { action, input, trace, runner, signal, refuse, complete } = call;
  const docker = createDocker({ runner, signal });
  const inspection = createDockerInspection({ docker, signal });

  if (action === 'status') {
    call.performs('Proxy.Status');

    return complete(await attempt(trace, () => ProxyStatus.execute({ docker, inspection })));
  }

  if (action === 'up') {
    call.performs('Proxy.Sync');

    return complete(await attempt(trace, () => ProxySync.execute({ docker, inspection })));
  }

  if (action === 'down') {
    call.performs('Proxy.Down');

    return complete(
      await attempt(trace, () => ProxyDown.execute({ docker, volumes: Boolean(input.volumes) })),
    );
  }

  if (action === 'trust') {
    call.performs('Proxy.Trust');

    return complete(
      await attempt(trace, () =>
        ProxyTrust.execute({ docker, runner, signal, print: Boolean(input.print) }),
      ),
    );
  }

  return refuse(`Unknown proxy action ${action}: use status, up, down or trust.`);
}
