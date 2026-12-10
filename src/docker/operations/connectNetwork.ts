import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type ConnectNetworkInput = { docker: Pick<Docker, 'command'>; network: string; container: string };

/** Connects a container to a network.
 * @returns Docker's outcome and whether it reports the network already settled.
 */
export const ConnectNetwork = operation({
  name: 'Docker.ConnectNetwork',
  context: ({ network, container }: ConnectNetworkInput) => ({ network, container }),
  process,
});

async function process({ docker, network, container }: ConnectNetworkInput) {
  const outcome = await docker.command(['network', 'connect', network, container]);

  return { outcome, settled: /already exists|not found|no such network/i.test(outcome.stderr) };
}
