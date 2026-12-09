import { operation } from '@/core/operation.ts';
import type { Docker } from '@/docker/lib/client.ts';

type DisconnectNetworkInput = {
  docker: Pick<Docker, 'command'>;
  network: string;
  container: string;
};

/** Disconnects a container from a network.
 * @returns Docker's outcome and whether it reports the network already settled.
 */
export const DisconnectNetwork = operation({
  name: 'Docker.DisconnectNetwork',
  context: ({ network, container }: DisconnectNetworkInput) => ({ network, container }),
  process,
});

async function process({ docker, network, container }: DisconnectNetworkInput) {
  const outcome = await docker.command(['network', 'disconnect', network, container]);

  return {
    outcome,
    settled: /already exists|not found|no such network|is not connected/i.test(outcome.stderr),
  };
}
